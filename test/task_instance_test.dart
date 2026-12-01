import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:household_rpg/data/models/models.dart';

void main() {
  test('rolling-instance: flag en laatste keer worden gelezen', () {
    final now = DateTime(2026, 11, 15, 10);
    final i = TaskInstance.fromMap('a', {
      'templateId': 't',
      'scheduledFor': Timestamp.fromDate(now),
      'dueAt': Timestamp.fromDate(now),
      'takeoverAllowedAt': Timestamp.fromDate(DateTime(2100)),
      'status': 'open',
      'coinsAwarded': 5,
      'title': 'Vuilnis',
      'description': '',
      'isRolling': true,
      'lastCompletedAt': Timestamp.fromDate(DateTime(2026, 11, 12)),
    });
    expect(i.isRolling, isTrue);
    expect(i.lastCompletedAt, DateTime(2026, 11, 12));
  });

  test('gewone instance is geen rolling en heeft geen laatste keer', () {
    final now = DateTime(2026, 11, 15);
    final i = TaskInstance.fromMap('b', {
      'templateId': 't',
      'scheduledFor': Timestamp.fromDate(now),
      'dueAt': Timestamp.fromDate(now),
      'takeoverAllowedAt': Timestamp.fromDate(now),
      'title': 'Koken',
    });
    expect(i.isRolling, isFalse);
    expect(i.lastCompletedAt, isNull);
  });

  test('schema-enum kent rolling en parsed die uit de naam', () {
    final t = TaskTemplate.fromMap('x', {
      'title': 'WC',
      'scheduleType': 'rolling',
      'intervalValue': 7,
    });
    expect(t.scheduleType, TaskScheduleType.rolling);
    expect(t.intervalValue, 7);
  });
}
