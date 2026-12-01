import { readFileSync } from "node:fs";
import { initializeApp, cert, applicationDefault, getApps } from "firebase-admin/app";
import { getFirestore, FieldValue, Timestamp } from "firebase-admin/firestore";
import { SKILLS, chunk, normTitle, toShopData, toTemplateData, toTemplatePatch } from "./mapping.js";

const ACTOR = process.env.RPG_ACTOR_UID || "mcp";
const BATCH = 200; // ruim onder de 500-writes-limiet (docs + events)

let _db;
function db() {
  if (_db) return _db;
  if (!getApps().length) {
    const keyPath = process.env.GOOGLE_APPLICATION_CREDENTIALS;
    initializeApp({
      credential: keyPath ? cert(JSON.parse(readFileSync(keyPath, "utf8"))) : applicationDefault(),
      projectId: process.env.FIREBASE_PROJECT_ID || "liferpg-2f2ae",
    });
  }
  _db = getFirestore();
  return _db;
}

// Spiegel van TaskMvpRepository._rollingInstanceData in de app: één open instance per rolling-template.
function rollingInstanceData(templateId, t, lastDone) {
  const now = new Date();
  const from = !lastDone || t.intervalValue <= 0
    ? (lastDone ?? now)
    : new Date(lastDone.getFullYear(), lastDone.getMonth(), lastDone.getDate() + t.intervalValue);
  return {
    templateId,
    scheduledFor: Timestamp.fromDate(from),
    dueAt: Timestamp.fromDate(from),
    takeoverAllowedAt: Timestamp.fromDate(new Date(2100, 0, 1)), // nooit automatisch "missed"
    status: "open",
    claimedByUserId: null,
    claimedAt: null,
    completedByUserId: null,
    completedAt: null,
    coinsAwarded: t.coinsBase,
    bonusReason: null,
    title: t.title,
    description: t.description ?? "",
    groupId: t.groupId ?? null,
    skillTypeIndex: t.skillTypeIndex ?? null,
    isRolling: true,
    lastCompletedAt: lastDone ? Timestamp.fromDate(lastDone) : null,
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  };
}

/** Zorgt dat een rolling-template precies één open instance heeft (laatste keer uit de voltooide instances). */
async function ensureRollingInstance(guildId, templateId, t) {
  const open = await guild(guildId)
    .collection("taskInstances")
    .where("templateId", "==", templateId)
    .where("status", "in", ["open", "claimed"])
    .get();
  if (open.docs.some((d) => d.data().isRolling === true)) return false;
  const done = await guild(guildId)
    .collection("taskInstances")
    .where("templateId", "==", templateId)
    .where("status", "==", "completed")
    .get();
  let last = null;
  for (const d of done.docs) {
    const at = d.data().completedAt?.toDate?.();
    if (at && (!last || at > last)) last = at;
  }
  await guild(guildId).collection("taskInstances").add(rollingInstanceData(templateId, t, last));
  return true;
}

const guild = (id) => db().collection("guilds").doc(id);

async function assertGuild(guildId) {
  const snap = await guild(guildId).get();
  if (!snap.exists) throw new Error(`Huishouden/guild "${guildId}" bestaat niet. Gebruik list_households.`);
  return snap;
}

const eventDoc = (guildId, type, extra) => ({
  type,
  templateId: null,
  instanceId: null,
  actorUserId: ACTOR,
  at: FieldValue.serverTimestamp(),
  payload: {},
  ...extra,
});

// ---------------------------------------------------------------- households
export async function listHouseholds() {
  const gs = await db().collection("guilds").get();
  const out = [];
  for (const g of gs.docs) {
    const members = await db().collection("users").where("guildId", "==", g.id).get();
    out.push({
      guildId: g.id,
      name: g.data().name ?? null,
      members: members.docs.map((m) => ({ uid: m.id, name: m.data().name ?? null })),
    });
  }
  return out;
}

// --------------------------------------------------------------------- tasks
export async function listTasks(guildId) {
  await assertGuild(guildId);
  const [tpl, groups] = await Promise.all([
    guild(guildId).collection("taskTemplates").where("active", "==", true).get(),
    guild(guildId).collection("taskGroups").get(),
  ]);
  const groupName = new Map(groups.docs.map((g) => [g.id, g.data().title]));
  return tpl.docs
    .map((d) => {
      const m = d.data();
      return {
        id: d.id,
        title: m.title,
        coins: m.coinsBase,
        schedule: m.scheduleType,
        skillTypeIndex: m.skillTypeIndex ?? null,
        quest: m.groupId ? groupName.get(m.groupId) ?? m.groupId : null,
      };
    })
    .sort((a, b) => a.title.localeCompare(b.title));
}

/**
 * Maakt task-templates aan. Slaat titels over die al bestaan (tenzij allowDuplicates).
 * De app genereert de instances zelf zodra de taken-pagina opent.
 */
export async function createTasks({ guildId, tasks, groupId = null, allowDuplicates = false, dryRun = false }) {
  await assertGuild(guildId);
  const col = guild(guildId).collection("taskTemplates");

  const existing = new Set();
  if (!allowDuplicates) {
    const snap = await col.where("active", "==", true).get();
    snap.docs.forEach((d) => existing.add(normTitle(d.data().title ?? "")));
  }

  const toCreate = [];
  const skipped = [];
  for (const t of tasks) {
    const key = normTitle(t.title);
    if (existing.has(key)) {
      skipped.push(t.title);
      continue;
    }
    existing.add(key); // ook dubbelen binnen dezelfde batch voorkomen
    toCreate.push({ t, data: toTemplateData(t, { groupId }) });
  }

  const created = [];
  const rollingNew = [];
  if (!dryRun) {
    for (const part of chunk(toCreate, BATCH)) {
      const batch = db().batch();
      for (const { t, data } of part) {
        const ref = col.doc();
        batch.set(ref, {
          ...data,
          scheduledDate: data.scheduledDate ? Timestamp.fromDate(new Date(`${data.scheduledDate}T00:00:00`)) : null,
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
        batch.set(
          guild(guildId).collection("taskEvents").doc(),
          eventDoc(guildId, "created_template", { templateId: ref.id, payload: { title: t.title } }),
        );
        created.push({ id: ref.id, title: t.title });
        if (data.scheduleType === "rolling") rollingNew.push({ id: ref.id, data });
      }
      await batch.commit();
    }
    for (const r of rollingNew) await ensureRollingInstance(guildId, r.id, r.data);
  } else {
    toCreate.forEach(({ t }) => created.push({ id: "(dry-run)", title: t.title }));
  }
  return { dryRun, created, skippedAsDuplicate: skipped };
}

export async function createQuest({ guildId, title, description = "", skill, bonusCoins = 0, subtasks, dryRun = false }) {
  await assertGuild(guildId);
  let groupId = "(dry-run)";
  if (!dryRun) {
    const ref = guild(guildId).collection("taskGroups").doc();
    await ref.set({
      title,
      description,
      skillTypeIndex: skill ? SKILLS.indexOf(skill) : null,
      bonusCoins,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    await guild(guildId).collection("taskEvents").add(eventDoc(guildId, "created_group", { payload: { title } }));
    groupId = ref.id;
  }
  const res = await createTasks({
    guildId,
    // subtaken erven de skill van de quest als ze er zelf geen hebben
    tasks: subtasks.map((s) => ({ ...s, skill: s.skill ?? skill })),
    groupId: dryRun ? null : groupId,
    allowDuplicates: true,
    dryRun,
  });
  return { groupId, quest: title, ...res };
}

/**
 * Wijzigt bestaande templates gedeeltelijk. Verandert het schema of de deadline, dan worden
 * open instances verwijderd (de app maakt ze opnieuw aan zodra de takenpagina opent);
 * anders worden titel/coins van open instances meegenomen, zoals de app zelf doet.
 */
export async function updateTasks({ guildId, updates, dryRun = false }) {
  await assertGuild(guildId);
  const col = guild(guildId).collection("taskTemplates");
  const updated = [];
  const notFound = [];
  for (const u of updates) {
    const snap = await col.doc(u.id).get();
    if (!snap.exists) {
      notFound.push(u.id);
      continue;
    }
    const { patch, regenerate } = toTemplatePatch(u);
    updated.push({ id: u.id, title: snap.data().title, changes: Object.keys(patch), openInstancesReset: regenerate });
    if (dryRun) continue;
    const { scheduledDate, ...rest } = patch;
    const data = { ...rest, updatedAt: FieldValue.serverTimestamp() };
    if ("scheduledDate" in patch) {
      data.scheduledDate = scheduledDate ? Timestamp.fromDate(new Date(`${scheduledDate}T00:00:00`)) : null;
    }
    const open = await guild(guildId)
      .collection("taskInstances")
      .where("templateId", "==", u.id)
      .where("status", "in", ["open", "claimed"])
      .get();
    const batch = db().batch();
    batch.set(snap.ref, data, { merge: true });
    for (const d of open.docs) {
      if (regenerate) batch.delete(d.ref);
      else {
        const sync = { updatedAt: FieldValue.serverTimestamp() };
        if (patch.title !== undefined) sync.title = patch.title;
        if (patch.coinsBase !== undefined) sync.coinsAwarded = patch.coinsBase;
        batch.set(d.ref, sync, { merge: true });
      }
    }
    batch.set(
      guild(guildId).collection("taskEvents").doc(),
      eventDoc(guildId, "updated_template", { templateId: u.id, payload: { title: patch.title ?? snap.data().title } }),
    );
    await batch.commit();
    const merged = { ...snap.data(), ...rest };
    if (merged.scheduleType === "rolling") await ensureRollingInstance(guildId, u.id, merged);
  }
  return { dryRun, updated, notFound };
}

/** Verwijdert templates + hun open instances (zoals de app: archiveTemplate). */
export async function deleteTasks({ guildId, templateIds, dryRun = false }) {
  await assertGuild(guildId);
  const col = guild(guildId).collection("taskTemplates");
  const deleted = [];
  const notFound = [];
  for (const id of templateIds) {
    const snap = await col.doc(id).get();
    if (!snap.exists) {
      notFound.push(id);
      continue;
    }
    deleted.push({ id, title: snap.data().title });
    if (dryRun) continue;
    const open = await guild(guildId)
      .collection("taskInstances")
      .where("templateId", "==", id)
      .where("status", "in", ["open", "claimed"])
      .get();
    const batch = db().batch();
    open.docs.forEach((d) => batch.delete(d.ref));
    batch.delete(snap.ref);
    batch.set(
      guild(guildId).collection("taskEvents").doc(),
      eventDoc(guildId, "deleted_template", { templateId: id, payload: { title: snap.data().title } }),
    );
    await batch.commit();
  }
  return { dryRun, deleted, notFound };
}

// ---------------------------------------------------------------------- shop
export async function listShopItems(guildId) {
  await assertGuild(guildId);
  const snap = await guild(guildId).collection("shopItems").orderBy("price").get();
  return snap.docs
    .filter((d) => (d.data().active ?? true) === true)
    .map((d) => ({ id: d.id, ...pick(d.data(), ["name", "price", "icon", "rarity", "category", "isGuildItem", "isSpecial", "description"]) }));
}

const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o[k] ?? null]));

export async function createShopItems({ guildId, items, overwrite = false, dryRun = false }) {
  await assertGuild(guildId);
  const col = guild(guildId).collection("shopItems");

  const created = [];
  const skipped = [];
  const plan = [];

  // bestaande namen om dubbelen te voorkomen (naast vaste id's)
  const existingNames = new Set();
  const snap = await col.get();
  snap.docs.forEach((d) => {
    if ((d.data().active ?? true) === true) existingNames.add(normTitle(d.data().name ?? ""));
  });

  for (const i of items) {
    const ref = i.id ? col.doc(i.id) : col.doc();
    const nameKey = normTitle(i.name);
    const idExists = i.id ? (await ref.get()).exists : false;
    if (!overwrite && (idExists || existingNames.has(nameKey))) {
      skipped.push(i.name);
      continue;
    }
    existingNames.add(nameKey);
    plan.push({ i, ref });
  }

  for (const part of chunk(plan, BATCH)) {
    const batch = db().batch();
    for (const { i, ref } of part) {
      if (!dryRun) {
        batch.set(
          ref,
          {
            ...toShopData(i),
            id: ref.id, // de app leest ook het id-veld
            createdAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true },
        );
      }
      created.push({ id: dryRun ? "(dry-run)" : ref.id, name: i.name, price: i.price });
    }
    if (!dryRun) await batch.commit();
  }
  return { dryRun, created, skippedAsDuplicate: skipped };
}

export async function archiveShopItems({ guildId, itemIds, dryRun = false }) {
  await assertGuild(guildId);
  const col = guild(guildId).collection("shopItems");
  const archived = [];
  const notFound = [];
  const batch = db().batch();
  for (const id of itemIds) {
    const snap = await col.doc(id).get();
    if (!snap.exists) {
      notFound.push(id);
      continue;
    }
    archived.push({ id, name: snap.data().name });
    batch.set(snap.ref, { active: false, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
  }
  if (!dryRun && archived.length) await batch.commit();
  return { dryRun, archived, notFound };
}
