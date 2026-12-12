/**
 * The RPC contract the desktop and terminal menu parts call (OpenCode 2.4.0).
 *
 * A plugin command registered through `context.command.transform` is scoped to
 * the server's own location; a session opened in another folder gets an empty
 * command list and `session.command` answers 404 (`command not found`). The RPC
 * service is server-wide, so the menu parts call this instead. The handler runs
 * the same manual table pass the `/cremate` command runs.
 *
 * ADR-0073: the definition also declares the pass lifecycle events the menu
 * parts subscribe to. Each event's payload is the JSON schema the host's
 * `events.emit` call validates against; the mount publishes the events, the
 * parts only render them.
 */

/** Stable contract id; the menu parts call it by this string. */
export const CREMATE_RPC_ID = 'cremator-opencode';

/** The one method: run the manual pass for a session. */
export const CREMATE_RPC_METHOD = 'cremate';

/**
 * The two manual items' labels, the owner's exact words (ADR-0122). The tier-2
 * label names where its fold lands, because this adapter folds at the host's
 * compaction hook only (ADR-0103) and the owner ruled the label must say so.
 */
export const MANUAL_T1_LABEL = 'T1 cremate now';

export const MANUAL_T2_LABEL = 'T2 cremate at next compaction';

/**
 * ADR-0122: the manual tier-2 fold. It orders the fold the host point runs,
 * so the next host compaction folds with it queued; the answer says the fold
 * lands there, because that is the one place this adapter applies a fold
 * (ADR-0103). A miss writes nothing and runs no tier-3 summary.
 */
export const CREMATE_RPC_METHOD_T2 = 'cremateT2';

/** The tier policy's read method (ISSUE-1192; ADR-0110). */
export const CREMATE_RPC_METHOD_POLICY_GET = 'policy.get';

/** The tier policy's write method; `clear: true` restores the mount's values. */
export const CREMATE_RPC_METHOD_POLICY_SET = 'policy.set';

/**
 * Writes the all-sessions defaults (ADR-0115): a draft of the fields it names,
 * or `fromSession: true` for the calling session's current effective values.
 */
export const CREMATE_RPC_METHOD_POLICY_SET_DEFAULTS = 'policy.setDefaults';

/** The manual pass began; emitted before the table's model call. */
export const CREMATE_RPC_EVENT_STARTED = 'started';

/** The manual pass ended; emitted after the ask for every pass that reached the table. */
export const CREMATE_RPC_EVENT_ENDED = 'ended';

/** The manual pass was refused or threw; emitted instead of `started`/`ended`. */
export const CREMATE_RPC_EVENT_FAILED = 'failed';

/** An apply landed removals new to this pass; never a re-application. */
export const CREMATE_RPC_EVENT_APPLIED = 'applied';

/** The payload field names the events and the method output share. */
export const CREMATE_RPC_FIELD_SESSION_ID = 'sessionID';
export const CREMATE_RPC_FIELD_TRIGGER = 'trigger';
export const CREMATE_RPC_FIELD_FIRED = 'fired';
export const CREMATE_RPC_FIELD_REASON = 'reason';
export const CREMATE_RPC_FIELD_ROWS = 'rows';
export const CREMATE_RPC_FIELD_REMOVALS = 'removals';
export const CREMATE_RPC_FIELD_BYTES = 'bytes';
/** ISSUE-1361: the lines a pass's partial keeps kept and dropped. */
export const CREMATE_RPC_FIELD_KEPT_LINES = 'keptLines';
export const CREMATE_RPC_FIELD_DROPPED_LINES = 'droppedLines';

/** The tier policy's field names, shared by both methods and the built GUI. */
export const CREMATE_RPC_FIELD_TIERED = 'tiered';
export const CREMATE_RPC_FIELD_AUTO_PRUNE = 'autoPrune';
export const CREMATE_RPC_FIELD_CLEAR = 'clear';
export const CREMATE_RPC_FIELD_T1_PERCENT = 't1Percent';
export const CREMATE_RPC_FIELD_T2_PERCENT = 't2Percent';
export const CREMATE_RPC_FIELD_T3_PERCENT = 't3Percent';
export const CREMATE_RPC_FIELD_WINDOW_TOKENS = 'windowTokens';
export const CREMATE_RPC_FIELD_HOST_POINT_TOKENS = 'hostPointTokens';
export const CREMATE_RPC_FIELD_T1_BAR_TOKENS = 't1BarTokens';
export const CREMATE_RPC_FIELD_EFFECTIVE = 'effective';
export const CREMATE_RPC_FIELD_EFFECTIVE_PERCENT = 'effectivePercent';
export const CREMATE_RPC_FIELD_STORED = 'stored';
export const CREMATE_RPC_FIELD_STORED_PERCENT = 'storedPercent';
export const CREMATE_RPC_FIELD_STORED_AUTO_PRUNE = 'storedAutoPrune';
export const CREMATE_RPC_FIELD_DEFAULT_PERCENT = 'defaultPercent';
export const CREMATE_RPC_FIELD_DEFAULT_TOKENS = 'defaultTokens';
export const CREMATE_RPC_FIELD_DEFAULT_AUTO_PRUNE = 'defaultAutoPrune';
export const CREMATE_RPC_FIELD_FROM_SESSION = 'fromSession';
export const CREMATE_RPC_FIELD_MAX_PERCENT = 'maxPercent';
export const CREMATE_RPC_FIELD_NEXT_FIRE_TOKENS = 'nextFireTokens';
/** ADR-0129: the option, and the fold the menu reports it arms. */
export const CREMATE_RPC_FIELD_STOP_AUTO_TRIGGER_NEAR_COMPACTION =
  'stopAutoTriggerNearCompaction';
export const CREMATE_RPC_FIELD_STORED_STOP_AUTO_TRIGGER_NEAR_COMPACTION =
  'storedStopAutoTriggerNearCompaction';
export const CREMATE_RPC_FIELD_DEFAULT_STOP_AUTO_TRIGGER_NEAR_COMPACTION =
  'defaultStopAutoTriggerNearCompaction';
export const CREMATE_RPC_FIELD_FOLD_ARMED = 'foldArmed';
export const CREMATE_RPC_FIELD_FOLD_AT_TOKENS = 'foldAtTokens';
export const CREMATE_RPC_FIELD_FOLD_AT_COMPACTION_POINT = 'foldAtCompactionPoint';

/** The one manual trigger the `started` event names. */
export const CREMATE_RPC_TRIGGER_MANUAL = 'manual';

/** The manual tier-2 order's own trigger name, kept apart from the pass's. */
export const CREMATE_RPC_TRIGGER_MANUAL_T2 = 'manual-t2';

/** One event's payload schema, sharing the `sessionID` field. */
function sessionEvent(
  properties: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
  required: readonly string[],
): Readonly<Record<string, unknown>> {
  return Object.freeze({
    type: 'object',
    properties: Object.freeze({
      [CREMATE_RPC_FIELD_SESSION_ID]: Object.freeze({ type: 'string' }),
      ...properties,
    }),
    required: Object.freeze([CREMATE_RPC_FIELD_SESSION_ID, ...required]),
    additionalProperties: false,
  });
}

/** One whole percent the slider can hold, or a whole token count. */
function wholeNumber(minimum: number, maximum?: number): Readonly<Record<string, unknown>> {
  return Object.freeze({
    type: 'integer',
    minimum,
    ...(maximum === undefined ? {} : { maximum }),
  });
}

/**
 * One block of the policy's answer. Every field is optional: a number the
 * server cannot know yet is omitted, not null, so the schema stays plain JSON
 * Schema (the host validates the handler's output against it).
 */
function policyBlock(field: (name: string) => Readonly<Record<string, unknown>>)
  : Readonly<Record<string, unknown>> {
  return Object.freeze({
    type: 'object',
    properties: Object.freeze({
      t1: field('t1'),
      t2: field('t2'),
      t3: field('t3'),
    }),
    additionalProperties: false,
  });
}

// ADR-0111: a whole percent in an answer is a usable slider value, 10..99.
const PERCENT_BLOCK = policyBlock(() => wholeNumber(10, 99));
const TOKEN_BLOCK = policyBlock(() => wholeNumber(0));

/** `policy.get`'s answer: effective values, the stored record, and a refusal. */
const POLICY_VIEW = Object.freeze({
  type: 'object',
  properties: Object.freeze({
    ok: Object.freeze({ type: 'boolean' }),
    [CREMATE_RPC_FIELD_TIERED]: Object.freeze({ type: 'boolean' }),
    [CREMATE_RPC_FIELD_AUTO_PRUNE]: Object.freeze({ type: 'boolean' }),
    [CREMATE_RPC_FIELD_WINDOW_TOKENS]: wholeNumber(0),
    [CREMATE_RPC_FIELD_HOST_POINT_TOKENS]: wholeNumber(0),
    [CREMATE_RPC_FIELD_T1_BAR_TOKENS]: wholeNumber(0),
    [CREMATE_RPC_FIELD_EFFECTIVE]: TOKEN_BLOCK,
    [CREMATE_RPC_FIELD_EFFECTIVE_PERCENT]: PERCENT_BLOCK,
    [CREMATE_RPC_FIELD_STORED]: TOKEN_BLOCK,
    [CREMATE_RPC_FIELD_STORED_PERCENT]: PERCENT_BLOCK,
    [CREMATE_RPC_FIELD_STORED_AUTO_PRUNE]: Object.freeze({ type: 'boolean' }),
    [CREMATE_RPC_FIELD_DEFAULT_PERCENT]: PERCENT_BLOCK,
    [CREMATE_RPC_FIELD_DEFAULT_TOKENS]: TOKEN_BLOCK,
    [CREMATE_RPC_FIELD_DEFAULT_AUTO_PRUNE]: Object.freeze({ type: 'boolean' }),
    [CREMATE_RPC_FIELD_MAX_PERCENT]: PERCENT_BLOCK,
    [CREMATE_RPC_FIELD_NEXT_FIRE_TOKENS]: wholeNumber(0),
    [CREMATE_RPC_FIELD_STOP_AUTO_TRIGGER_NEAR_COMPACTION]: Object.freeze({ type: 'boolean' }),
    [CREMATE_RPC_FIELD_STORED_STOP_AUTO_TRIGGER_NEAR_COMPACTION]:
      Object.freeze({ type: 'boolean' }),
    [CREMATE_RPC_FIELD_DEFAULT_STOP_AUTO_TRIGGER_NEAR_COMPACTION]:
      Object.freeze({ type: 'boolean' }),
    [CREMATE_RPC_FIELD_FOLD_ARMED]: Object.freeze({ type: 'boolean' }),
    [CREMATE_RPC_FIELD_FOLD_AT_TOKENS]: wholeNumber(0),
    [CREMATE_RPC_FIELD_FOLD_AT_COMPACTION_POINT]: Object.freeze({ type: 'boolean' }),
    [CREMATE_RPC_FIELD_REASON]: Object.freeze({ type: 'string' }),
  }),
  required: Object.freeze(['ok', CREMATE_RPC_FIELD_TIERED,
    CREMATE_RPC_FIELD_AUTO_PRUNE, CREMATE_RPC_FIELD_MAX_PERCENT]),
  additionalProperties: false,
});

/** `policy.get` takes only the session; `policy.set` also takes the draft. */
const POLICY_SET_INPUT = Object.freeze({
  type: 'object',
  properties: Object.freeze({
    [CREMATE_RPC_FIELD_SESSION_ID]: Object.freeze({ type: 'string' }),
    [CREMATE_RPC_FIELD_CLEAR]: Object.freeze({ type: 'boolean' }),
    [CREMATE_RPC_FIELD_AUTO_PRUNE]: Object.freeze({ type: 'boolean' }),
    [CREMATE_RPC_FIELD_STOP_AUTO_TRIGGER_NEAR_COMPACTION]: Object.freeze({ type: 'boolean' }),
    [CREMATE_RPC_FIELD_T1_PERCENT]: wholeNumber(10, 99),
    [CREMATE_RPC_FIELD_T2_PERCENT]: wholeNumber(10, 99),
    [CREMATE_RPC_FIELD_T3_PERCENT]: wholeNumber(10, 99),
  }),
  required: Object.freeze([CREMATE_RPC_FIELD_SESSION_ID]),
  additionalProperties: false,
});

/**
 * `policy.setDefaults` takes the same draft of fields, or `fromSession` to copy
 * what this session's sliders show. A field left out stays as the defaults
 * record has it; `clear: true` is the one thing that removes the record whole
 * (ADR-0115 decision 6), and it takes nothing else — the same shape `policy.set`
 * already uses for a session's own record.
 */
const POLICY_SET_DEFAULTS_INPUT = Object.freeze({
  type: 'object',
  properties: Object.freeze({
    [CREMATE_RPC_FIELD_SESSION_ID]: Object.freeze({ type: 'string' }),
    [CREMATE_RPC_FIELD_FROM_SESSION]: Object.freeze({ type: 'boolean' }),
    [CREMATE_RPC_FIELD_CLEAR]: Object.freeze({ type: 'boolean' }),
    [CREMATE_RPC_FIELD_AUTO_PRUNE]: Object.freeze({ type: 'boolean' }),
    [CREMATE_RPC_FIELD_STOP_AUTO_TRIGGER_NEAR_COMPACTION]: Object.freeze({ type: 'boolean' }),
    [CREMATE_RPC_FIELD_T1_PERCENT]: wholeNumber(10, 99),
    [CREMATE_RPC_FIELD_T2_PERCENT]: wholeNumber(10, 99),
    [CREMATE_RPC_FIELD_T3_PERCENT]: wholeNumber(10, 99),
  }),
  required: Object.freeze([CREMATE_RPC_FIELD_SESSION_ID]),
  additionalProperties: false,
});

/** The portable definition the host's RPC service registers. */
export const CREMATE_RPC_DEFINITION = Object.freeze({
  id: CREMATE_RPC_ID,
  methods: {
    [CREMATE_RPC_METHOD]: {
      input: Object.freeze({
        type: 'object',
        properties: Object.freeze({
          [CREMATE_RPC_FIELD_SESSION_ID]: Object.freeze({ type: 'string' }),
        }),
        required: Object.freeze([CREMATE_RPC_FIELD_SESSION_ID]),
        additionalProperties: false,
      }),
      output: Object.freeze({
        type: 'object',
        properties: Object.freeze({
          ok: Object.freeze({ type: 'boolean' }),
          [CREMATE_RPC_FIELD_FIRED]: Object.freeze({ type: 'boolean' }),
          [CREMATE_RPC_FIELD_REASON]: Object.freeze({ type: 'string' }),
          [CREMATE_RPC_FIELD_ROWS]: Object.freeze({ type: 'integer' }),
        }),
        required: Object.freeze(['ok']),
        additionalProperties: false,
      }),
    },
    [CREMATE_RPC_METHOD_T2]: {
      input: Object.freeze({
        type: 'object',
        properties: Object.freeze({
          [CREMATE_RPC_FIELD_SESSION_ID]: Object.freeze({ type: 'string' }),
        }),
        required: Object.freeze([CREMATE_RPC_FIELD_SESSION_ID]),
        additionalProperties: false,
      }),
      output: Object.freeze({
        type: 'object',
        properties: Object.freeze({
          ok: Object.freeze({ type: 'boolean' }),
          [CREMATE_RPC_FIELD_FIRED]: Object.freeze({ type: 'boolean' }),
          [CREMATE_RPC_FIELD_REASON]: Object.freeze({ type: 'string' }),
          [CREMATE_RPC_FIELD_ROWS]: Object.freeze({ type: 'integer' }),
        }),
        required: Object.freeze(['ok']),
        additionalProperties: false,
      }),
    },
    [CREMATE_RPC_METHOD_POLICY_GET]: {
      input: Object.freeze({
        type: 'object',
        properties: Object.freeze({
          [CREMATE_RPC_FIELD_SESSION_ID]: Object.freeze({ type: 'string' }),
        }),
        required: Object.freeze([CREMATE_RPC_FIELD_SESSION_ID]),
        additionalProperties: false,
      }),
      output: POLICY_VIEW,
    },
    [CREMATE_RPC_METHOD_POLICY_SET]: {
      input: POLICY_SET_INPUT,
      output: POLICY_VIEW,
    },
    [CREMATE_RPC_METHOD_POLICY_SET_DEFAULTS]: {
      input: POLICY_SET_DEFAULTS_INPUT,
      output: POLICY_VIEW,
    },
  },
  /**
   * 2.4.0's definition shape: each event is `{ schema }`, a JSON schema over an
   * object payload (`Rpc.PortableDefinition.events` in `@opencode/schema`).
   */
  events: Object.freeze({
    [CREMATE_RPC_EVENT_STARTED]: Object.freeze({
      schema: sessionEvent({
        [CREMATE_RPC_FIELD_TRIGGER]: Object.freeze({
          type: 'string',
          enum: Object.freeze([CREMATE_RPC_TRIGGER_MANUAL, CREMATE_RPC_TRIGGER_MANUAL_T2]),
        }),
      }, [CREMATE_RPC_FIELD_TRIGGER]),
    }),
    [CREMATE_RPC_EVENT_ENDED]: Object.freeze({
      schema: sessionEvent({
        [CREMATE_RPC_FIELD_FIRED]: Object.freeze({ type: 'boolean' }),
        [CREMATE_RPC_FIELD_REASON]: Object.freeze({ type: 'string' }),
        [CREMATE_RPC_FIELD_ROWS]: Object.freeze({ type: 'integer' }),
      }, [CREMATE_RPC_FIELD_FIRED, CREMATE_RPC_FIELD_REASON, CREMATE_RPC_FIELD_ROWS]),
    }),
    [CREMATE_RPC_EVENT_FAILED]: Object.freeze({
      schema: sessionEvent({
        [CREMATE_RPC_FIELD_REASON]: Object.freeze({ type: 'string' }),
      }, [CREMATE_RPC_FIELD_REASON]),
    }),
    [CREMATE_RPC_EVENT_APPLIED]: Object.freeze({
      schema: sessionEvent({
        [CREMATE_RPC_FIELD_REMOVALS]: Object.freeze({ type: 'integer' }),
        [CREMATE_RPC_FIELD_BYTES]: Object.freeze({ type: 'integer' }),
        /**
         * ISSUE-1361: present only when the pass kept part of a unit. The card
         * prints these instead of the partial unit's whole length.
         */
        [CREMATE_RPC_FIELD_KEPT_LINES]: wholeNumber(0),
        [CREMATE_RPC_FIELD_DROPPED_LINES]: wholeNumber(0),
      }, [CREMATE_RPC_FIELD_REMOVALS, CREMATE_RPC_FIELD_BYTES]),
    }),
  }),
});
