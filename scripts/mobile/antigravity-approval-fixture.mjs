import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

// The assistant cannot finish until both native cards are answered, in order.
export function interactionSequence(id) {
  const trajectoryId = randomUUID();
  let index = -1;
  let resume;
  const requests = [
    {
      askQuestion: {
        questions: [
          {
            question: 'Test color?',
            options: [
              { id: '1', text: 'AH-BLUE' },
              { id: '2', text: 'AH-GREEN' },
            ],
          },
        ],
      },
    },
    { permission: { resource: { action: 'command', target: '/usr/bin/printf AH-TEST' } } },
  ];
  function step(i) {
    const requestedInteraction = requests[i];
    return {
      metadata: { sourceTrajectoryStepInfo: { trajectoryId, cascadeId: id, stepIndex: i + 2 } },
      type: i === 0 ? 'CORTEX_STEP_TYPE_ASK_QUESTION' : 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_WAITING',
      requestedInteraction,
    };
  }
  const completed = [];
  return {
    start(done) {
      assert.equal(index, -1);
      index = 0;
      resume = done;
    },
    get index() {
      return index;
    },
    current: () => (requests[index] ? step(index) : undefined),
    read: async () => ({ steps: [...completed, ...(requests[index] ? [step(index)] : [])] }),
    async send({ cascadeId, interaction }) {
      assert.equal(cascadeId, id);
      assert.equal(interaction.trajectoryId, trajectoryId);
      assert.equal(interaction.stepIndex, index + 2);
      if (index === 0)
        assert.deepEqual(interaction.askQuestion.responses[0].selectedOptionIds, ['1']);
      else
        assert.deepEqual(interaction.permission, { allow: false, scope: 'PERMISSION_SCOPE_ONCE' });
      completed.push({
        ...step(index),
        status: 'CORTEX_STEP_STATUS_DONE',
        completedInteractions: [{ request: requests[index], response: interaction }],
      });
      index++;
      if (index === 2) resume();
      return {};
    },
    verify() {
      assert.equal(index, 2, 'missing question answer or tool denial');
    },
  };
}
