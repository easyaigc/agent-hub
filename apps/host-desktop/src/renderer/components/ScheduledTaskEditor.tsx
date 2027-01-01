import { useEffect, useRef, useState } from 'react';
import type {
  ScheduledTaskAgent,
  ScheduledTaskCompletionMode,
  ScheduledTaskSessionMode,
  CreateScheduledTaskInput,
} from '@codex-manage/protocol';
import type {
  DesktopScheduledTaskDto,
  ScheduledTaskHostSummaryDto,
  DefaultModelsSettingsDto,
  AgentModelCatalogsSnapshotDto,
} from '../../shared/ipc-contract.js';
import { formatUserVisibleError } from '../../shared/redaction.js';
import {
  MAX_ESTIMATED_DURATION_MINUTES,
  relaxTimeoutForEstimatedDuration,
} from '../../shared/scheduled-task-timeline.js';
import {
  frequencyDraft,
  scheduleFromDraft,
  scheduleChanged,
  previewSchedule,
  WEEK_DAYS,
  DAY_NAMES,
  type FrequencyDraft,
} from '../../shared/scheduled-task-frequency.js';
import { AGENT_META, ScheduleIcon } from './ScheduledTaskVisuals.js';
import {
  backfillScheduledTaskModelState,
  createScheduledTaskModelState,
  handleScheduledTaskAgentChange,
  handleScheduledTaskEffortInput,
  handleScheduledTaskModelInput,
  handleScheduledTaskSessionModeChange,
  validateScheduledTaskModel,
  type ScheduledTaskFieldSource,
} from '../../shared/settings-helpers.js';

export interface TaskEditorTarget {
  entry?: DesktopScheduledTaskDto;
  hostKey: string;
  date: Date;
  fromSlot?: boolean;
  duration?: number;
}

interface EditorProps {
  target: TaskEditorTarget;
  hosts: readonly ScheduledTaskHostSummaryDto[];
  defaultModels: DefaultModelsSettingsDto | null;
  modelCatalogs: AgentModelCatalogsSnapshotDto | null;
  now: Date;
  onClose: () => void;
  onSaved: (entry: DesktopScheduledTaskDto) => void;
}

interface TaskFormState {
  hostKey: string;
  name: string;
  agent: ScheduledTaskAgent;
  sessionMode: ScheduledTaskSessionMode;
  threadId: string;
  model: string;
  effort: string;
  completionMode: ScheduledTaskCompletionMode;
  idleWarnMinutes: number;
  timeoutMinutes: number;
  estimatedDurationMinutes: string;
  prompt: string;
}

function FrequencyFields({
  value: d,
  onChange,
  remote,
}: {
  value: FrequencyDraft;
  onChange: (d: FrequencyDraft) => void;
  remote: boolean;
}) {
  const patch = (change: Partial<FrequencyDraft>) => onChange({ ...d, ...change });
  return (
    <div className="sched-field">
      <span>执行频率</span>
      <div className="sched-segments" role="group" aria-label="执行频率">
        {(
          [
            ['daily', '每天'],
            ['weekdays', '工作日'],
            ['weekly', '每周'],
            ['once', '仅一次'],
            ['custom', '自定义'],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            aria-pressed={d.frequency === key}
            onClick={() => patch({ frequency: key })}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="sched-trigger">
        {d.frequency === 'custom' ? (
          <>
            <select
              aria-label="自定义规则"
              value={d.customKind}
              onChange={(e) =>
                patch({ customKind: e.target.value === 'interval' ? 'interval' : 'cron' })
              }
            >
              <option value="cron">Cron 表达式</option>
              <option value="interval">固定间隔</option>
            </select>
            {d.customKind === 'cron' ? (
              <input
                className="mono"
                type="text"
                aria-label="Cron 表达式"
                placeholder="分 时 日 月 周，例如 30 9 * * 1-5"
                value={d.cron}
                onChange={(e) => patch({ cron: e.target.value })}
              />
            ) : (
              <>
                每隔
                <input
                  type="number"
                  min={5}
                  max={10080}
                  aria-label="间隔分钟数"
                  value={d.interval}
                  onChange={(e) => patch({ interval: e.target.value })}
                />
                分钟执行一次
              </>
            )}
          </>
        ) : (
          <>
            {d.frequency === 'weekly' && (
              <div className="sched-weekdays" role="group" aria-label="执行日，可多选">
                {WEEK_DAYS.map((n) => (
                  <button
                    key={n}
                    type="button"
                    aria-label={'周' + DAY_NAMES[n]}
                    aria-pressed={d.weekdays.includes(n)}
                    onClick={() =>
                      patch({
                        weekdays: WEEK_DAYS.filter((day) =>
                          day === n ? !d.weekdays.includes(day) : d.weekdays.includes(day),
                        ),
                      })
                    }
                  >
                    {DAY_NAMES[n]}
                  </button>
                ))}
              </div>
            )}
            {d.frequency === 'once' && (
              <input
                aria-label="执行日期"
                type="date"
                value={d.date}
                onChange={(e) => patch({ date: e.target.value })}
              />
            )}
            <input
              type="time"
              aria-label="执行时间"
              value={d.time}
              onChange={(e) => patch({ time: e.target.value })}
            />
            <small>
              {remote && d.frequency !== 'once'
                ? '执行电脑时间'
                : Intl.DateTimeFormat().resolvedOptions().timeZone === 'Asia/Shanghai'
                  ? '北京时间'
                  : '本机时间'}
            </small>
          </>
        )}
      </div>
    </div>
  );
}

function nextLabel(
  draft: FrequencyDraft,
  now: Date,
  task: DesktopScheduledTaskDto['task'] | undefined,
  changed: boolean,
  remote: boolean,
) {
  if (task && !task.enabled) return '已暂停';
  try {
    if (remote && changed && draft.frequency !== 'once') return '以执行电脑为准';
    const iso = task && !changed ? task.nextRunAt : previewSchedule(draft, now, task?.createdAt);
    if (!iso) return '暂无后续执行';
    const at = new Date(iso);
    const label =
      at.toDateString() === now.toDateString()
        ? '今天'
        : at.getMonth() + 1 + '月' + at.getDate() + '日';
    return label + ' ' + at.toTimeString().slice(0, 5);
  } catch {
    return '待设置';
  }
}

export function ScheduledTaskEditor({
  target,
  hosts,
  defaultModels,
  modelCatalogs,
  now,
  onClose,
  onSaved,
}: EditorProps) {
  const { entry } = target;
  const task = entry?.task;
  const creating = !entry;
  const dialog = useRef<HTMLDialogElement>(null);
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const [advanced, setAdvanced] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [initial] = useState(() => frequencyDraft(target.date, task?.schedule, target.fromSlot));
  const [schedule, setSchedule] = useState(initial);
  const changed = !task || scheduleChanged(initial, schedule);
  const [modelSource, setModelSource] = useState<ScheduledTaskFieldSource>(
    creating ? 'prefill' : 'saved',
  );
  const [effortSource, setEffortSource] = useState<ScheduledTaskFieldSource>(
    creating ? 'prefill' : 'saved',
  );
  const [form, setForm] = useState<TaskFormState>(() => {
    const defaults = createScheduledTaskModelState('antigravity', 'new-archive', defaultModels);
    const duration = task?.estimatedDurationMinutes ?? target.duration;
    return {
      hostKey: target.hostKey,
      name: task?.name ?? '',
      agent: task?.agent ?? 'antigravity',
      sessionMode: task?.sessionMode ?? 'new-archive',
      threadId: task?.threadId ?? '',
      model: task ? (task.model ?? '') : defaults.model,
      effort: task ? (task.effort ?? '') : defaults.effort,
      completionMode: task?.completionMode ?? 'auto',
      idleWarnMinutes: task?.idleWarnMinutes ?? 15,
      timeoutMinutes:
        task?.timeoutMinutes ?? relaxTimeoutForEstimatedDuration(60, duration ?? null),
      estimatedDurationMinutes: duration ? String(duration) : '',
      prompt: task?.prompt ?? '',
    };
  });
  const remote = entry
    ? !entry.isLocal
    : hosts.some((h) => h.hostKey === form.hostKey && !h.isLocal);

  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  // If user clicked Create before getUserSettings() finished, backfill untouched prefill fields.
  useEffect(() => {
    if (!creating || !defaultModels) return;
    setForm((prev) => {
      const next = backfillScheduledTaskModelState(
        {
          model: prev.model,
          effort: prev.effort,
          modelSource,
          effortSource,
        },
        prev.agent,
        prev.sessionMode,
        defaultModels,
      );
      if (next.model === prev.model && next.effort === prev.effort) return prev;
      return { ...prev, model: next.model, effort: next.effort };
    });
  }, [creating, defaultModels, effortSource, modelSource]);

  function insertVariable(token: string) {
    const el = promptRef.current!;
    const { selectionStart: start, selectionEnd: end } = el;
    setForm((prev) => ({
      ...prev,
      prompt: prev.prompt.slice(0, start) + token + prev.prompt.slice(end),
    }));
    el.focus();
    requestAnimationFrame(() => el.setSelectionRange(start + token.length, start + token.length));
  }

  const save = async () => {
    if (saving) return;
    if (!form.name.trim()) return setError('请填写任务名称');
    if (!form.prompt.trim()) return setError('请填写任务内容');
    if (form.sessionMode === 'reuse' && !form.threadId.trim()) {
      setAdvanced(true);
      return setError('请填写目标会话 ID');
    }
    const estimated = form.estimatedDurationMinutes.trim()
      ? Number(form.estimatedDurationMinutes)
      : null;
    if (
      estimated !== null &&
      (!Number.isInteger(estimated) || estimated < 1 || estimated > MAX_ESTIMATED_DURATION_MINUTES)
    ) {
      setAdvanced(true);
      return setError('预计时长须为 1–' + MAX_ESTIMATED_DURATION_MINUTES + ' 的整数（分钟）');
    }
    const modelError = validateScheduledTaskModel(
      form.agent,
      form.model,
      form.effort,
      modelCatalogs?.[form.agent],
    );
    if (modelError) {
      setAdvanced(true);
      return setError(modelError);
    }
    setError('');
    setSaving(true);
    try {
      const input: Omit<CreateScheduledTaskInput, 'schedule'> = {
        name: form.name.trim(),
        agent: form.agent,
        prompt: form.prompt.trim(),
        sessionMode: form.sessionMode,
        ...(form.threadId.trim() || task?.threadId
          ? { threadId: form.threadId.trim() || null }
          : {}),
        ...(form.model.trim() || task?.model ? { model: form.model.trim() || null } : {}),
        ...(form.effort.trim() || task?.effort ? { effort: form.effort.trim() || null } : {}),
        completionMode: form.completionMode,
        idleWarnMinutes: form.idleWarnMinutes,
        timeoutMinutes: relaxTimeoutForEstimatedDuration(form.timeoutMinutes, estimated),
        ...(estimated !== null || task?.estimatedDurationMinutes != null
          ? { estimatedDurationMinutes: estimated }
          : {}),
      };
      const saved = entry
        ? await window.hostDesktop.updateScheduledTask({
            hostKey: entry.hostKey,
            scheduleId: entry.task.id,
            input: { ...input, ...(changed ? { schedule: scheduleFromDraft(schedule) } : {}) },
          })
        : await window.hostDesktop.createScheduledTask({
            hostKey: form.hostKey,
            input: {
              ...input,
              schedule: scheduleFromDraft(schedule),
              onMissed: 'skip',
              onBusy: 'queue',
            },
          });
      onSaved(saved);
    } catch (err) {
      setError(formatUserVisibleError(err, '保存定时任务失败'));
      setSaving(false);
    }
  };
  return (
    <dialog
      className="sched-editor"
      ref={dialog}
      aria-labelledby="sched-title"
      onCancel={(e) => {
        e.preventDefault();
        if (!saving) onClose();
      }}
    >
      <div className="sched-editor-head">
        <h2 id="sched-title">{creating ? '新建定时任务' : '编辑定时任务'}</h2>
        <button
          className="sched-icon-btn"
          type="button"
          aria-label="关闭"
          disabled={saving}
          onClick={onClose}
        >
          <ScheduleIcon name="close" />
        </button>
      </div>
      <div className="sched-editor-body">
        <fieldset className="sched-form" disabled={saving} onChange={() => setError('')}>
          <label className="sched-field">
            任务名称
            <input
              type="text"
              autoFocus
              placeholder="例如，每日早报汇总"
              value={form.name}
              onChange={(e) => setForm((prev) => ({ ...prev, name: e.target.value }))}
            />
          </label>
          <div className="sched-field">
            <div className="sched-between">
              <label htmlFor="sched-prompt">任务内容</label>
              <select
                className="sched-insert"
                aria-label="插入变量"
                value=""
                onChange={(e) => insertVariable(e.target.value)}
              >
                <option value="" disabled>
                  {'{ } 插入变量'}
                </option>
                {['{date}', '{time}', '{hostName}'].map((v, i) => (
                  <option key={v} value={v}>
                    {['日期', '时间', '电脑名'][i]} {v}
                  </option>
                ))}
              </select>
            </div>
            <textarea
              rows={3}
              id="sched-prompt"
              ref={promptRef}
              placeholder="希望 Agent 到点后做什么？"
              value={form.prompt}
              onChange={(e) => setForm((prev) => ({ ...prev, prompt: e.target.value }))}
            />
          </div>
          <FrequencyFields
            value={schedule}
            onChange={(d) => {
              setError('');
              setSchedule(d);
            }}
            remote={remote}
          />
          <div className="sched-executor">
            <label className="sched-field">
              执行电脑
              {entry ? (
                <span className="sched-locked">
                  <span title={entry.hostName}>
                    {entry.hostName}
                    {entry.isLocal ? '（本机）' : ''}
                  </span>
                  <ScheduleIcon name="lock" />
                </span>
              ) : (
                <select
                  value={form.hostKey}
                  aria-label="执行电脑"
                  onChange={(e) => setForm((prev) => ({ ...prev, hostKey: e.target.value }))}
                >
                  {hosts.length === 0 ? (
                    <option value="local">本机 Host</option>
                  ) : (
                    hosts.map((h) => (
                      <option key={h.hostKey} value={h.hostKey} disabled={!h.supported}>
                        {h.isLocal ? `${h.hostName}（本机）` : h.hostName}
                        {!h.supported ? '（版本较旧）' : !h.reachable ? '（离线）' : ''}
                      </option>
                    ))
                  )}
                </select>
              )}
            </label>
            <div className="sched-field">
              <label>执行 Agent</label>
              <div className="sched-segments sched-agents">
                {(['antigravity', 'codex', 'easywork'] as const).map((ak) => (
                  <button
                    key={ak}
                    type="button"
                    aria-pressed={form.agent === ak}
                    onClick={() => {
                      if (form.agent === ak) return;
                      const nextState = handleScheduledTaskAgentChange(
                        ak,
                        form.sessionMode,
                        creating,
                        defaultModels,
                      );
                      setModelSource(nextState.modelSource);
                      setEffortSource(nextState.effortSource);
                      setForm((prev) => ({
                        ...prev,
                        agent: ak,
                        model: nextState.model,
                        effort: nextState.effort,
                      }));
                    }}
                  >
                    <span className="sched-dot" style={{ backgroundColor: AGENT_META[ak].color }} />
                    {AGENT_META[ak].label}
                  </button>
                ))}
              </div>
            </div>
          </div>
          <div className="sched-advanced">
            <button
              className="sched-disclosure"
              type="button"
              aria-expanded={advanced}
              onClick={() => setAdvanced(!advanced)}
            >
              <ScheduleIcon name="settings" />
              高级设置<small>会话、模型、时长与超时</small>
              <ScheduleIcon name="down" />
            </button>
            {advanced && (
              <div className="sched-settings">
                <div className="sched-field-grid2">
                  <div className="sched-field">
                    <label>会话策略</label>
                    <select
                      aria-label="会话策略"
                      value={form.sessionMode}
                      onChange={(e) => {
                        const nextMode = e.target.value as ScheduledTaskSessionMode;
                        const nextState = handleScheduledTaskSessionModeChange(
                          {
                            model: form.model,
                            effort: form.effort,
                            modelSource,
                            effortSource,
                          },
                          form.agent,
                          form.sessionMode,
                          nextMode,
                          creating,
                          defaultModels,
                        );
                        setModelSource(nextState.modelSource);
                        setEffortSource(nextState.effortSource);
                        setForm((prev) => ({
                          ...prev,
                          sessionMode: nextMode,
                          model: nextState.model,
                          effort: nextState.effort,
                        }));
                      }}
                    >
                      <option value="new-archive">每次新建并完结归档</option>
                      <option value="new-keep">每次新建并保留</option>
                      <option value="reuse">复用指定会话</option>
                    </select>
                  </div>

                  <div className="sched-field">
                    <label>任务收口模式</label>
                    <select
                      aria-label="任务收口模式"
                      value={form.completionMode}
                      onChange={(e) =>
                        setForm((prev) => ({
                          ...prev,
                          completionMode: e.target.value as ScheduledTaskCompletionMode,
                        }))
                      }
                    >
                      <option value="auto">混合自动（推荐）</option>
                      <option value="explicit">显式回执（长/跨机任务）</option>
                    </select>
                  </div>
                </div>

                {form.sessionMode === 'reuse' && (
                  <div className="sched-field">
                    <label>目标会话 ID（threadId / conversationId）</label>
                    <input
                      aria-label="目标会话 ID（threadId / conversationId）"
                      type="text"
                      className="mono"
                      placeholder="填写已有会话 ID"
                      value={form.threadId}
                      onChange={(e) => setForm((prev) => ({ ...prev, threadId: e.target.value }))}
                    />
                  </div>
                )}
                <div className="sched-field-grid2">
                  <div className="sched-field">
                    <label>模型</label>
                    <input
                      aria-label="模型"
                      type="text"
                      className="mono"
                      data-field="sched-model"
                      placeholder="跟随目标终端默认"
                      value={form.model}
                      onChange={(e) => {
                        const nextState = handleScheduledTaskModelInput(
                          {
                            model: form.model,
                            effort: form.effort,
                            modelSource,
                            effortSource,
                          },
                          form.agent,
                          e.target.value,
                          defaultModels,
                          {
                            creating,
                            sessionMode: form.sessionMode,
                            catalog: modelCatalogs?.[form.agent] ?? null,
                          },
                        );
                        setModelSource(nextState.modelSource);
                        setEffortSource(nextState.effortSource);
                        setForm((prev) => ({
                          ...prev,
                          model: nextState.model,
                          effort: nextState.effort,
                        }));
                      }}
                    />
                  </div>
                  <div className="sched-field">
                    <label>推理强度</label>
                    <input
                      aria-label="推理强度"
                      type="text"
                      className="mono"
                      data-field="sched-effort"
                      placeholder="跟随模型默认"
                      value={form.effort}
                      onChange={(e) => {
                        const nextState = handleScheduledTaskEffortInput(
                          {
                            model: form.model,
                            effort: form.effort,
                            modelSource,
                            effortSource,
                          },
                          e.target.value,
                        );
                        setEffortSource(nextState.effortSource);
                        setForm((prev) => ({ ...prev, effort: nextState.effort }));
                      }}
                    />
                  </div>
                </div>
                <div className="sched-durations">
                  <div className="sched-field">
                    <div className="sched-between">
                      <label htmlFor="sched-duration">预计时长（分）</label>
                      {form.estimatedDurationMinutes !== '' && (
                        <button
                          type="button"
                          className="sched-link"
                          onClick={() =>
                            setForm((prev) => ({ ...prev, estimatedDurationMinutes: '' }))
                          }
                        >
                          自动
                        </button>
                      )}
                    </div>
                    <input
                      id="sched-duration"
                      type="number"
                      min={1}
                      max={MAX_ESTIMATED_DURATION_MINUTES}
                      placeholder="自动估算"
                      value={form.estimatedDurationMinutes}
                      onChange={(e) => {
                        const raw = e.target.value;
                        const n = Number(raw);
                        setForm((prev) => ({
                          ...prev,
                          estimatedDurationMinutes: raw,
                          timeoutMinutes: relaxTimeoutForEstimatedDuration(
                            prev.timeoutMinutes,
                            n >= 1 && n <= MAX_ESTIMATED_DURATION_MINUTES ? Math.round(n) : null,
                          ),
                        }));
                      }}
                    />
                  </div>
                  <div className="sched-field">
                    <label htmlFor="sched-idle">未汇报提醒（分）</label>
                    <input
                      type="number"
                      min={1}
                      max={1440}
                      id="sched-idle"
                      value={form.idleWarnMinutes}
                      onChange={(e) =>
                        setForm((prev) => ({
                          ...prev,
                          idleWarnMinutes: Math.max(1, Number(e.target.value) || 15),
                        }))
                      }
                    />
                  </div>
                  <div className="sched-field">
                    <label htmlFor="sched-timeout">超时上限（分）</label>
                    <input
                      type="number"
                      min={1}
                      max={1440}
                      id="sched-timeout"
                      value={form.timeoutMinutes}
                      onChange={(e) =>
                        setForm((prev) => ({
                          ...prev,
                          timeoutMinutes: Math.max(1, Number(e.target.value) || 60),
                        }))
                      }
                    />
                  </div>
                </div>
              </div>
            )}
          </div>
        </fieldset>
      </div>
      {error && (
        <div className="sched-error" role="alert">
          {error}
        </div>
      )}
      <div className="sched-editor-footer">
        <span aria-live="polite">
          下次执行 <strong>{nextLabel(schedule, now, task, changed, remote)}</strong>
        </span>
        <button className="btn" type="button" disabled={saving} onClick={onClose}>
          取消
        </button>
        <button
          className="btn btn-primary"
          type="button"
          disabled={saving}
          onClick={() => void save()}
        >
          {saving ? '保存中…' : creating ? '创建任务' : '保存更改'}
        </button>
      </div>
    </dialog>
  );
}
