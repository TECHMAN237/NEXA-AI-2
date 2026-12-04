import './setup.js';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { createUser, today, tomorrow } from './helpers.js';
import { createToolRegistry, ToolRegistry } from '../tools/index.js';
import type { ToolContext } from '../tools/ToolRegistry.js';
import { agentRegistry } from '../orchestration/AgentRegistry.js';
import type { AgentName } from '../orchestration/types.js';
import { dbService } from '../server/db.js';
import { addDays, getZonedNow } from '../utils/timezone.js';
import { TEST_TIMEZONE } from './setup.js';

let requestCounter = 0;
function ctx(userId: string, agent: AgentName, overrides: Partial<ToolContext> = {}): ToolContext {
  requestCounter++;
  return {
    userId,
    conversationId: dbService.getOrCreateConversation(userId).id,
    requestId: `req-test-${requestCounter}`,
    agent,
    timezone: TEST_TIMEZONE,
    now: getZonedNow(TEST_TIMEZONE),
    ...overrides
  };
}

const REQUIRED_TOOLS = [
  'create_reminder', 'get_reminder', 'list_reminders', 'update_reminder', 'delete_reminder',
  'create_event', 'get_event', 'list_events', 'update_event', 'delete_event',
  'generate_study_plan', 'get_study_plan', 'update_study_plan',
  'get_student_profile', 'get_study_tracking_data',
  'save_vault_memory', 'search_vault_memory', 'update_vault_memory', 'delete_vault_memory',
  'get_conversation_context', 'update_conversation_summary'
];

describe('tool registry', () => {
  const tools = createToolRegistry();

  test('every required tool is registered with input and output schemas', () => {
    for (const name of REQUIRED_TOOLS) assert.ok(tools.has(name), `missing tool: ${name}`);
    const described = tools.describe();
    assert.equal(described.length, REQUIRED_TOOLS.length);
    for (const tool of described) {
      assert.ok(tool.description.length > 10, `${tool.name} has a description`);
      assert.equal((tool.input_schema as any).type, 'object', `${tool.name} declares an input schema`);
      assert.equal((tool.output_schema as any).type, 'object', `${tool.name} declares an output schema`);
    }
  });

  test('every tool an agent is granted actually exists', () => {
    for (const agent of agentRegistry.list()) {
      for (const tool of agent.tools) assert.ok(tools.has(tool), `${agent.name} is granted unknown tool ${tool}`);
    }
  });

  test('agents can only call the tools on their allow-list', async () => {
    const user = createUser();
    const input = { title: 'Study', date: tomorrow(), time: '18:00' };

    for (const agent of ['conversation', 'intent', 'response', 'memory', 'vault', 'event', 'study_tracking'] as AgentName[]) {
      const result = await tools.execute('create_reminder', input, ctx(user, agent));
      assert.equal(result.ok, false, `${agent} must not create reminders`);
      assert.equal(result.error?.code, 'permission_denied');
    }
    assert.equal(dbService.getReminders(user).length, 0);

    // The Conversation Agent has no tools at all.
    for (const name of REQUIRED_TOOLS) {
      assert.equal(agentRegistry.canUseTool('conversation', name), false);
    }
    // The Study Tracking Agent is read-only.
    assert.equal(agentRegistry.get('study_tracking').canMutate, false);
    assert.equal((await tools.execute('save_vault_memory', { content: 'x' }, ctx(user, 'study_tracking'))).error?.code, 'permission_denied');

    const allowed = await tools.execute('create_reminder', input, ctx(user, 'reminder'));
    assert.equal(allowed.ok, true);
  });

  test('a tool call without a real user is refused', async () => {
    const result = await tools.execute('list_reminders', {}, ctx('user-that-does-not-exist', 'reminder', { conversationId: 'none' }));
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, 'not_authorized');
    const empty = await tools.execute('list_reminders', {}, { ...ctx(createUser(), 'reminder'), userId: '' });
    assert.equal(empty.error?.code, 'not_authorized');
  });

  test('inputs are validated before anything is written', async () => {
    const user = createUser();
    const bad: Array<[string, unknown]> = [
      ['impossible date', { title: 'A', date: '2027-02-30', time: '10:00' }],
      ['wrong date format', { title: 'A', date: 'tomorrow', time: '10:00' }],
      ['invalid time', { title: 'A', date: tomorrow(), time: '25:00' }],
      ['empty title', { title: '   ', date: tomorrow(), time: '10:00' }],
      ['missing time', { title: 'A', date: tomorrow() }],
      ['negative offset', { title: 'A', date: tomorrow(), time: '10:00', notification_offsets_minutes: [-5] }],
      ['not an object', 'DROP TABLE reminders']
    ];
    for (const [label, input] of bad) {
      const result = await tools.execute('create_reminder', input, ctx(user, 'reminder'));
      assert.equal(result.ok, false, label);
      assert.equal(result.error?.code, 'invalid_input', label);
    }
    const past = await tools.execute('create_reminder', { title: 'Too late', date: addDays(today(), -1), time: '10:00' }, ctx(user, 'reminder'));
    assert.equal(past.error?.code, 'invalid_input');
    assert.match(past.error!.message, /already passed/);
    assert.equal(dbService.getReminders(user).length, 0);
  });

  test('ownership: one user cannot read, change or delete another user\'s records', async () => {
    const alice = createUser('alice');
    const bob = createUser('bob');
    const reminder = (await tools.execute('create_reminder', { title: 'Alice private', date: tomorrow(), time: '09:00' }, ctx(alice, 'reminder'))).data.reminder;
    const event = (await tools.execute('create_event', { title: 'Alice gala', date: addDays(today(), 5) }, ctx(alice, 'event'))).data.event;
    const note = (await tools.execute('save_vault_memory', { content: 'Alice secret note' }, ctx(alice, 'vault'))).data.item;

    const attempts: Array<[string, unknown, AgentName]> = [
      ['get_reminder', { id: reminder.id }, 'reminder'],
      ['update_reminder', { id: reminder.id, time: '23:00' }, 'reminder'],
      ['delete_reminder', { id: reminder.id }, 'reminder'],
      ['get_event', { id: event.id }, 'event'],
      ['update_event', { id: event.id, title: 'Hijacked' }, 'event'],
      ['delete_event', { id: event.id }, 'event'],
      ['update_vault_memory', { id: note.id, content: 'overwritten' }, 'vault'],
      ['delete_vault_memory', { id: note.id }, 'vault']
    ];
    for (const [tool, input, agent] of attempts) {
      const result = await tools.execute(tool, input, ctx(bob, agent));
      assert.equal(result.ok, false, `${tool} as another user`);
      assert.equal(result.error?.code, 'not_found', `${tool} must not reveal that the record exists`);
    }

    // Listing and searching as Bob never surface Alice's data.
    assert.equal((await tools.execute('list_reminders', { scope: 'all' }, ctx(bob, 'reminder'))).data.total, 0);
    assert.equal((await tools.execute('list_events', { scope: 'all' }, ctx(bob, 'event'))).data.total, 0);
    assert.equal((await tools.execute('search_vault_memory', { query: 'Alice secret note' }, ctx(bob, 'vault'))).data.items.length, 0);

    // Alice's records are untouched.
    assert.equal(dbService.getReminders(alice)[0].time, '09:00');
    assert.equal(dbService.getEvents(alice)[0].title, 'Alice gala');
    assert.equal(dbService.getMemoryVaultItems(alice)[0].content, 'Alice secret note');
  });

  test('duplicate prevention: the same reminder, event or note is never stored twice', async () => {
    const user = createUser();
    const first = await tools.execute('create_reminder', { title: 'Study CSC305', date: tomorrow(), time: '18:30' }, ctx(user, 'reminder'));
    const again = await tools.execute('create_reminder', { title: '  study csc305 ', date: tomorrow(), time: '18:30' }, ctx(user, 'reminder'));
    assert.equal(first.duplicate, undefined);
    assert.equal(again.ok, true);
    assert.equal(again.duplicate, true);
    assert.equal(again.recordId, first.recordId);
    assert.equal(dbService.getReminders(user).length, 1);
    // A different time is a different reminder.
    await tools.execute('create_reminder', { title: 'Study CSC305', date: tomorrow(), time: '20:00' }, ctx(user, 'reminder'));
    assert.equal(dbService.getReminders(user).length, 2);

    const day = addDays(today(), 6);
    await tools.execute('create_event', { title: 'Majestical Night', date: day, time: '15:00' }, ctx(user, 'event'));
    const eventAgain = await tools.execute('create_event', { title: 'majestical night', date: day }, ctx(user, 'event'));
    assert.equal(eventAgain.duplicate, true);
    assert.equal(dbService.getEvents(user).length, 1);

    await tools.execute('save_vault_memory', { content: 'My locker is number 12.' }, ctx(user, 'vault'));
    const noteAgain = await tools.execute('save_vault_memory', { content: 'my locker is number 12' }, ctx(user, 'vault'));
    assert.equal(noteAgain.duplicate, true);
    assert.equal(dbService.getMemoryVaultItems(user).length, 1);
  });

  test('re-creating a record after deleting it works (no stale idempotency)', async () => {
    const user = createUser();
    const input = { title: 'Gym', date: tomorrow(), time: '07:00' };
    const created = await tools.execute('create_reminder', input, ctx(user, 'reminder'));
    await tools.execute('delete_reminder', { id: created.recordId }, ctx(user, 'reminder'));
    assert.equal(dbService.getReminders(user).length, 0);
    const recreated = await tools.execute('create_reminder', input, ctx(user, 'reminder'));
    assert.equal(recreated.ok, true);
    assert.notEqual(recreated.recordId, created.recordId);
    assert.equal(dbService.getReminders(user).length, 1);
  });

  test('the same write requested twice within one turn executes once', async () => {
    const user = createUser();
    const sameTurn = ctx(user, 'vault');
    const first = await tools.execute('save_vault_memory', { content: 'Deadline is Friday.' }, sameTurn);
    const second = await tools.execute('save_vault_memory', { content: 'Deadline is Friday.' }, sameTurn);
    assert.equal(first.ok, true);
    assert.equal(second.duplicate, true);
    assert.equal(dbService.getMemoryVaultItems(user).length, 1);
  });

  test('update and delete change exactly the targeted record and leave an activity trail', async () => {
    const user = createUser();
    const a = (await tools.execute('create_reminder', { title: 'Essay', date: tomorrow(), time: '10:00' }, ctx(user, 'reminder'))).data.reminder;
    const b = (await tools.execute('create_reminder', { title: 'Lab report', date: tomorrow(), time: '14:00' }, ctx(user, 'reminder'))).data.reminder;

    const updated = await tools.execute('update_reminder', { id: a.id, time: '11:30' }, ctx(user, 'reminder'));
    assert.equal(updated.ok, true);
    assert.deepEqual(updated.data.previous, { title: 'Essay', date: tomorrow(), time: '10:00' });
    assert.equal(dbService.getReminders(user).find(r => r.id === a.id)!.time, '11:30');
    assert.equal(dbService.getReminders(user).find(r => r.id === b.id)!.time, '14:00');

    const nothing = await tools.execute('update_reminder', { id: a.id }, ctx(user, 'reminder'));
    assert.equal(nothing.error?.code, 'invalid_input', 'an update with no change is rejected');

    const deleted = await tools.execute('delete_reminder', { id: b.id }, ctx(user, 'reminder'));
    assert.equal(deleted.ok, true);
    assert.deepEqual(dbService.getReminders(user).map(r => r.id), [a.id]);
    assert.equal((await tools.execute('delete_reminder', { id: b.id }, ctx(user, 'reminder'))).error?.code, 'not_found');

    const history = dbService.getDb().notification_history.filter(h => h.user_id === user).map(h => h.title);
    assert.ok(history.some(t => /Reminder Created/.test(t)));
    assert.ok(history.some(t => /Reminder Updated/.test(t)));
    assert.ok(history.some(t => /Reminder Deleted/.test(t)));
  });

  test('a failing tool returns a clean error and does not crash the caller', async () => {
    const registry = new ToolRegistry();
    registry.register({
      name: 'get_reminder',
      description: 'A tool whose backend is broken',
      kind: 'read',
      inputSchema: z.object({ id: z.string() }),
      outputSchema: z.object({ ok: z.boolean() }),
      handler() {
        throw new Error('disk on fire: /secret/path/db.json');
      }
    });
    const result = await registry.execute('get_reminder', { id: 'x' }, ctx(createUser(), 'reminder'));
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, 'internal_error');
    assert.doesNotMatch(result.error!.message, /secret|disk on fire/, 'internal details are not leaked to the model');
  });

  test('an unknown tool name is rejected', async () => {
    const result = await tools.execute('run_sql', { query: 'select * from users' }, ctx(createUser(), 'reminder'));
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, 'not_found');
  });
});

describe('study and planning tools', () => {
  const tools = createToolRegistry();

  test('study tracking data is reported as recorded — an empty record stays empty', async () => {
    const user = createUser();
    const empty = await tools.execute('get_study_tracking_data', {}, ctx(user, 'study_tracking'));
    assert.equal(empty.ok, true);
    assert.equal(empty.data.has_data, false);
    assert.deepEqual(empty.data.subjects, []);
    assert.deepEqual(empty.data.upcoming, []);
    assert.equal(empty.data.hours_per_day, null);
    assert.equal((dbService.getDb().study_tracking || []).some(st => st.user_id === user), false, 'reading must not create a record');

    const examDate = addDays(today(), 12);
    dbService.saveStudyTracking(user, {
      subjects: [{ id: 'a', name: 'CSC305', level: 35 }, { id: 'b', name: 'MAT201', level: 82 }, { id: 'c', name: 'PHY110', level: 48 }],
      normal_exam_date: examDate
    });
    const data = (await tools.execute('get_study_tracking_data', {}, ctx(user, 'study_tracking'))).data;
    assert.equal(data.has_data, true);
    assert.deepEqual(data.weak_subjects.map((s: any) => s.name), ['CSC305', 'PHY110']);
    assert.equal(data.upcoming[0].date, examDate);
    assert.equal(data.upcoming[0].days_left, 12);
  });

  test('a plan respects the availability window, existing events, breaks and durations', async () => {
    const user = createUser();
    const day = addDays(today(), 3);
    await tools.execute('create_event', { title: 'Department meeting', date: day, time: '10:00' }, ctx(user, 'event'));

    const result = await tools.execute('generate_study_plan', {
      date: day,
      available_from: '08:00',
      available_until: '18:00',
      tasks: [
        { title: 'Study mathematics', duration_minutes: 120 },
        { title: 'Work on my project', duration_minutes: 180 },
        { title: 'Prepare a presentation' }
      ]
    }, ctx(user, 'planning'));
    assert.equal(result.ok, true);

    const blocks = (result.data.plan.timeline as Array<{ time: string; title: string }>).map(b => {
      const [start, end] = b.time.split(' - ');
      const toMin = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
      return { title: b.title, start: toMin(start), end: toMin(end) };
    });
    for (const block of blocks) {
      assert.ok(block.start >= 8 * 60 && block.end <= 18 * 60, `${block.title} is inside the available window`);
      assert.ok(block.end <= 10 * 60 || block.start >= 11 * 60, `${block.title} does not overlap the meeting`);
    }
    const sorted = blocks.slice().sort((a, b) => a.start - b.start);
    for (let i = 1; i < sorted.length; i++) {
      assert.ok(sorted[i].start >= sorted[i - 1].end, 'blocks never overlap');
    }
    const minutesFor = (pattern: RegExp) => blocks.filter(b => pattern.test(b.title)).reduce((sum, b) => sum + (b.end - b.start), 0);
    assert.equal(minutesFor(/mathematics/i), 120);
    assert.equal(minutesFor(/project/i), 180);
    assert.ok(blocks.filter(b => /project/i.test(b.title)).length >= 2, 'a three-hour task is split into focus blocks');
    assert.ok(blocks.some(b => /lunch/i.test(b.title)), 'a meal break is reserved');
    assert.deepEqual(result.data.kept_free_for.map((k: any) => k.title), ['Department meeting']);
    assert.ok(result.data.assumptions.some((a: string) => /presentation/i.test(a)), 'an assumed duration is disclosed');
    assert.equal(result.data.reminders_created, false);
    assert.equal(dbService.getReminders(user).length, 0, 'a plan does not create reminders unless asked');
    assert.equal(dbService.getPlans(user).length, 1, 'the plan is saved');
  });

  test('a plan that cannot fit says what was left out; a new plan for the same day replaces the old one', async () => {
    const user = createUser();
    const day = addDays(today(), 4);
    const tight = await tools.execute('generate_study_plan', {
      date: day, available_from: '09:00', available_until: '11:00',
      tasks: [{ title: 'Essay draft', duration_minutes: 90 }, { title: 'Problem set', duration_minutes: 120 }]
    }, ctx(user, 'planning'));
    assert.equal(tight.ok, true);
    assert.equal(tight.data.unscheduled.length, 1);
    assert.equal(tight.data.unscheduled[0].title, 'Problem set');

    const second = await tools.execute('generate_study_plan', {
      date: day, tasks: [{ title: 'Reading', duration_minutes: 60 }]
    }, ctx(user, 'planning'));
    assert.equal(second.data.replaced_existing, true);
    assert.equal(dbService.getPlans(user).length, 1);
    assert.equal(dbService.getPlans(user)[0].timeline.length, 1);

    const impossible = await tools.execute('generate_study_plan', {
      date: day, available_from: '09:00', available_until: '09:20', tasks: [{ title: 'Thesis', duration_minutes: 240 }]
    }, ctx(user, 'planning'));
    assert.equal(impossible.ok, false);
    assert.equal(impossible.error?.code, 'conflict');
  });

  test('a saved plan can be modified: move, remove and add', async () => {
    const user = createUser();
    const day = addDays(today(), 5);
    const plan = (await tools.execute('generate_study_plan', {
      date: day, available_from: '08:00', available_until: '12:00',
      tasks: [{ title: 'Algebra', duration_minutes: 60 }, { title: 'Chemistry', duration_minutes: 60 }]
    }, ctx(user, 'planning'))).data.plan;

    const result = await tools.execute('update_study_plan', {
      plan_id: plan.id,
      move: [{ title: 'Chemistry', start_time: '15:00' }],
      remove: ['Algebra'],
      add: [{ title: 'Essay outline', duration_minutes: 45 }]
    }, ctx(user, 'planning'));
    assert.equal(result.ok, true);
    const titles = result.data.plan.timeline.map((b: any) => b.title);
    assert.ok(!titles.includes('Algebra'));
    assert.ok(titles.includes('Essay outline'));
    assert.match(result.data.plan.timeline.find((b: any) => b.title === 'Chemistry').time, /^15:00 - 16:00$/);

    const other = createUser('other');
    assert.equal((await tools.execute('update_study_plan', { plan_id: plan.id, remove: ['Chemistry'] }, ctx(other, 'planning'))).error?.code, 'not_found');
  });
});
