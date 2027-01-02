import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  InstalledLocalAppOption,
  PasswordStrengthResult,
  TotpCodeResult,
  VaultAppBinding,
  VaultItemAgentAccess,
  VaultItemCategory,
  VaultItemSummary,
  VaultUrlRule,
} from '../../shared/vault-types.js';
import type {
  VaultCopyFieldKind,
  VaultRevealedSecretDto,
  VaultSnapshotDto,
  VaultUpsertItemInputDto,
} from '../../shared/ipc-contract.js';
import { formatUserVisibleError } from '../../shared/redaction.js';
import { NoticeDialog } from './NoticeDialog.js';

type VaultFilterKind = 'all' | 'favorite' | 'web' | 'app' | 'secret' | 'health' | 'trash';

interface PasswordVaultToolProps {
  snapshot: VaultSnapshotDto | null;
  openGeneratorSignal: number;
  pinned?: boolean;
  onTogglePin?: () => void;
  onSnapshotChange: (next: VaultSnapshotDto) => void;
  onBackToToolbox: () => void;
  onOpenSettings: () => void;
  onToast: (text: string, tone?: 'success' | 'danger' | 'neutral') => void;
}

const DEFAULT_AUTO_TYPE = '{USERNAME}{TAB}{PASSWORD}';

interface ItemFormState {
  id?: string;
  title: string;
  username: string;
  password: string;
  url: string;
  extraUrls: VaultUrlRule[];
  firstUrlMatchMode: VaultUrlRule['matchMode'];
  category: VaultItemCategory;
  categoryTouched: boolean;
  appIdentifier: string;
  appDisplayName: string;
  windowTitleContains: string;
  extraApps: VaultAppBinding[];
  firstAppPlatform?: 'darwin' | 'win32' | undefined;
  firstAppDisplayName?: string | undefined;
  totpSecret: string;
  autoTypeSequence: string;
  notes: string;
  tags: string[];
  agentAccess: VaultItemAgentAccess;
}

function createEmptyForm(): ItemFormState {
  return {
    title: '',
    username: '',
    password: '',
    url: '',
    extraUrls: [],
    firstUrlMatchMode: 'origin',
    category: 'web',
    categoryTouched: false,
    appIdentifier: '',
    appDisplayName: '',
    windowTitleContains: '',
    extraApps: [],
    totpSecret: '',
    autoTypeSequence: DEFAULT_AUTO_TYPE,
    notes: '',
    tags: [],
    agentAccess: 'inherit',
  };
}

export function PasswordVaultTool({
  snapshot,
  openGeneratorSignal,
  pinned = false,
  onTogglePin,
  onSnapshotChange,
  onBackToToolbox,
  onOpenSettings,
  onToast,
}: PasswordVaultToolProps) {
  const [filter, setFilter] = useState<VaultFilterKind>('all');
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [revealed, setRevealed] = useState<VaultRevealedSecretDto | null>(null);
  const [showSecretPassword, setShowSecretPassword] = useState(false);
  const [totp, setTotp] = useState<TotpCodeResult | null>(null);
  const [clipboardRemaining, setClipboardRemaining] = useState<number>(0);

  // Unlock / init state
  const [masterInput, setMasterInput] = useState('');
  const [masterConfirm, setMasterConfirm] = useState('');
  const [masterStrength, setMasterStrength] = useState<PasswordStrengthResult | null>(null);
  const [busyAuth, setBusyAuth] = useState(false);

  // Item create/edit modal state
  const [itemModalOpen, setItemModalOpen] = useState(false);
  const [itemForm, setItemForm] = useState<ItemFormState>(createEmptyForm);
  const [formShowPassword, setFormShowPassword] = useState(false);
  const [formMoreExpanded, setFormMoreExpanded] = useState(false);
  const [formSaving, setFormSaving] = useState(false);
  const [formStrength, setFormStrength] = useState<PasswordStrengthResult | null>(null);
  const [inlineRuleError, setInlineRuleError] = useState<string | null>(null);
  const [installedApps, setInstalledApps] = useState<readonly InstalledLocalAppOption[]>([]);
  const [loadingInstalledApps, setLoadingInstalledApps] = useState(false);
  const [appQuery, setAppQuery] = useState('');
  const [appDropdownOpen, setAppDropdownOpen] = useState(false);

  // Inline password rule state (directly under password input in create/edit form)
  const [inlineLen, setInlineLen] = useState(20);
  const [inlineUpper, setInlineUpper] = useState(true);
  const [inlineLower, setInlineLower] = useState(true);
  const [inlineDigits, setInlineDigits] = useState(true);
  const [inlineSymbols, setInlineSymbols] = useState(true);
  const [inlineNoAmb, setInlineNoAmb] = useState(true);

  // Standalone Password Generator modal state
  const [genModalOpen, setGenModalOpen] = useState(false);
  const [genMode, setGenMode] = useState<'random' | 'phrase'>('random');
  const [genLen, setGenLen] = useState(20);
  const [genUpper, setGenUpper] = useState(true);
  const [genLower, setGenLower] = useState(true);
  const [genDigits, setGenDigits] = useState(true);
  const [genSymbols, setGenSymbols] = useState(true);
  const [genNoAmb, setGenNoAmb] = useState(true);
  const [genWords, setGenWords] = useState(4);
  const [genPhraseCap, setGenPhraseCap] = useState(true);
  const [genPhraseNum, setGenPhraseNum] = useState(true);
  const [genOutput, setGenOutput] = useState('');
  const [genStrength, setGenStrength] = useState<PasswordStrengthResult | null>(null);
  const [genError, setGenError] = useState<string | null>(null);

  // Serialized NoticeDialog state
  const [notice, setNotice] = useState<{
    title: string;
    message: string;
    confirmLabel?: string;
    onConfirm?: () => void;
  } | null>(null);

  const lastGenSignalRef = useRef(openGeneratorSignal);

  // Load fresh snapshot on mount
  useEffect(() => {
    void window.hostDesktop
      .vaultGetSnapshot()
      .then((next) => onSnapshotChange(next))
      .catch(() => {});
  }, [onSnapshotChange]);

  // Open standalone generator when triggered from System Tray
  useEffect(() => {
    if (openGeneratorSignal !== lastGenSignalRef.current) {
      lastGenSignalRef.current = openGeneratorSignal;
      setGenModalOpen(true);
    }
  }, [openGeneratorSignal]);

  // Track clipboard countdown without inserting any layout-shifting banner
  useEffect(() => {
    const expiresAt = snapshot?.clipboard.active ? snapshot.clipboard.expiresAt : undefined;
    if (!expiresAt) {
      setClipboardRemaining(0);
      return;
    }
    const tick = () => {
      const left = Math.max(0, Math.ceil((Date.parse(expiresAt) - Date.now()) / 1000));
      setClipboardRemaining(left);
    };
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [snapshot?.clipboard.active, snapshot?.clipboard.expiresAt]);

  // Clear local secret memory when vault locks
  useEffect(() => {
    if (!snapshot || snapshot.locked) {
      setRevealed(null);
      setShowSecretPassword(false);
      setTotp(null);
      setItemModalOpen(false);
    }
  }, [snapshot?.locked, snapshot]);

  // Estimate strength for first-run master password
  useEffect(() => {
    if (snapshot?.initialized || !masterInput) {
      setMasterStrength(null);
      return;
    }
    let cancelled = false;
    void window.hostDesktop
      .vaultEstimateStrength(masterInput)
      .then((s) => {
        if (!cancelled) setMasterStrength(s);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [masterInput, snapshot?.initialized]);

  // Estimate strength for form password
  useEffect(() => {
    if (!itemModalOpen || !itemForm.password) {
      setFormStrength(null);
      return;
    }
    let cancelled = false;
    void window.hostDesktop
      .vaultEstimateStrength(itemForm.password)
      .then((s) => {
        if (!cancelled) setFormStrength(s);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [itemForm.password, itemModalOpen]);

  // Load installed local desktop applications when Create/Edit modal opens
  useEffect(() => {
    if (!itemModalOpen) {
      setAppDropdownOpen(false);
      return;
    }
    let cancelled = false;
    setLoadingInstalledApps(true);
    void window.hostDesktop
      .vaultListInstalledApps()
      .then((apps) => {
        if (!cancelled) setInstalledApps(apps);
      })
      .catch(() => {
        if (!cancelled) setInstalledApps([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingInstalledApps(false);
      });
    return () => {
      cancelled = true;
    };
  }, [itemModalOpen]);

  const filteredLocalApps = useMemo(() => {
    const q = appQuery.trim().toLowerCase();
    if (!q) return installedApps.slice(0, 60);
    return installedApps
      .filter(
        (a) => a.displayName.toLowerCase().includes(q) || a.appIdentifier.toLowerCase().includes(q),
      )
      .slice(0, 60);
  }, [appQuery, installedApps]);

  const handleSelectLocalApp = useCallback((appOption: InstalledLocalAppOption) => {
    setItemForm((prev) => ({
      ...prev,
      appIdentifier: appOption.appIdentifier,
      appDisplayName: appOption.displayName,
      category: prev.categoryTouched ? prev.category : prev.url.trim() ? prev.category : 'app',
    }));
    setAppQuery(appOption.displayName);
    setAppDropdownOpen(false);
  }, []);

  const handlePickLocalAppDialog = useCallback(async () => {
    try {
      const res = await window.hostDesktop.vaultPickLocalApp();
      if (res.canceled) return;
      if (res.app) {
        handleSelectLocalApp(res.app);
        setInstalledApps((prev) =>
          prev.some((a) => a.appIdentifier.toLowerCase() === res.app!.appIdentifier.toLowerCase())
            ? prev
            : [res.app!, ...prev],
        );
      } else if (res.errorMessage) {
        onToast(res.errorMessage, 'danger');
      }
    } catch (err) {
      onToast(formatUserVisibleError(err, '选择本地应用失败'), 'danger');
    }
  }, [handleSelectLocalApp, onToast]);

  // Standalone generator refresh
  const refreshStandaloneGenerator = useCallback(async () => {
    setGenError(null);
    try {
      const res =
        genMode === 'random'
          ? await window.hostDesktop.vaultGeneratePassword({
              length: genLen,
              uppercase: genUpper,
              lowercase: genLower,
              digits: genDigits,
              symbols: genSymbols,
              excludeAmbiguous: genNoAmb,
            })
          : await window.hostDesktop.vaultGeneratePassphrase({
              wordCount: genWords,
              separator: '-',
              capitalize: genPhraseCap,
              includeNumber: genPhraseNum,
            });
      setGenOutput(res.password);
      setGenStrength(res.strength);
    } catch (err) {
      setGenError(formatUserVisibleError(err, '无法生成密码，请检查规则选项'));
    }
  }, [
    genDigits,
    genLen,
    genLower,
    genMode,
    genNoAmb,
    genPhraseCap,
    genPhraseNum,
    genSymbols,
    genUpper,
    genWords,
  ]);

  useEffect(() => {
    if (genModalOpen) {
      void refreshStandaloneGenerator();
    }
  }, [genModalOpen, refreshStandaloneGenerator]);

  // Filter items
  const filteredItems = useMemo(() => {
    const all = snapshot?.items ?? [];
    const q = search.trim().toLowerCase();
    return all.filter((item) => {
      const isTrashed = Boolean(item.deletedAt);
      if (filter === 'trash') {
        if (!isTrashed) return false;
      } else {
        if (isTrashed) return false;
        if (filter === 'favorite' && !item.favorite) return false;
        if (filter === 'web' && item.category !== 'web') return false;
        if (filter === 'app' && item.category !== 'app') return false;
        if (filter === 'secret' && item.category !== 'secret') return false;
        if (filter === 'health' && !item.isWeak && !item.isReused) return false;
      }
      if (!q) return true;
      return [
        item.title,
        item.username,
        ...item.urls.map((u) => u.url),
        ...item.apps.map((a) => `${a.displayName} ${a.appIdentifier}`),
        item.notesPreview,
      ]
        .join(' ')
        .toLowerCase()
        .includes(q);
    });
  }, [filter, search, snapshot?.items]);

  // Auto-select first item when selection is missing
  useEffect(() => {
    if (filteredItems.length === 0) {
      setSelectedId(null);
      setRevealed(null);
      setShowSecretPassword(false);
      setTotp(null);
      return;
    }
    if (!selectedId || !filteredItems.some((it) => it.id === selectedId)) {
      setSelectedId(filteredItems[0]!.id);
      setRevealed(null);
      setShowSecretPassword(false);
      setTotp(null);
    }
  }, [filteredItems, selectedId]);

  const selectedItem: VaultItemSummary | null = useMemo(
    () => filteredItems.find((it) => it.id === selectedId) ?? null,
    [filteredItems, selectedId],
  );

  // Live TOTP ticker for selected item
  useEffect(() => {
    if (!selectedItem || !selectedItem.hasTotp || selectedItem.deletedAt || snapshot?.locked) {
      setTotp(null);
      return;
    }
    let cancelled = false;
    const fetchTotp = () => {
      void window.hostDesktop
        .vaultGetTotp(selectedItem.id)
        .then((res) => {
          if (!cancelled) setTotp(res);
        })
        .catch(() => {
          if (!cancelled) setTotp(null);
        });
    };
    fetchTotp();
    const timer = setInterval(fetchTotp, 1000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [selectedItem?.id, selectedItem?.hasTotp, selectedItem?.deletedAt, snapshot?.locked]);

  // Escape closes modals cleanly
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (genModalOpen) setGenModalOpen(false);
        else if (itemModalOpen) setItemModalOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [genModalOpen, itemModalOpen]);

  // ==================== HANDLERS ====================

  const handleInitialize = async () => {
    if (masterInput.length < 8) {
      setNotice({
        title: '主密码过短',
        message: '主密码长度至少需要 8 位，建议使用强密码或词组。',
      });
      return;
    }
    if (masterInput !== masterConfirm) {
      setNotice({ title: '两次密码不一致', message: '请确认两次输入的主密码完全一致。' });
      return;
    }
    setBusyAuth(true);
    try {
      const next = await window.hostDesktop.vaultInitialize(masterInput);
      setMasterInput('');
      setMasterConfirm('');
      onSnapshotChange(next);
      onToast('密码箱已创建并解锁（本地零知识加密）');
    } catch (err) {
      setNotice({
        title: '创建密码箱失败',
        message: formatUserVisibleError(err, '创建密码箱失败，请重试'),
      });
    } finally {
      setBusyAuth(false);
    }
  };

  const handleUnlock = async () => {
    if (!masterInput) return;
    setBusyAuth(true);
    try {
      const next = await window.hostDesktop.vaultUnlock(masterInput);
      setMasterInput('');
      onSnapshotChange(next);
      onToast('密码箱已解锁');
    } catch (err) {
      setNotice({
        title: '解锁失败',
        message: formatUserVisibleError(err, '主密码错误或密文校验失败'),
      });
    } finally {
      setBusyAuth(false);
    }
  };

  const handleBiometricUnlock = async () => {
    setBusyAuth(true);
    try {
      const next = await window.hostDesktop.vaultUnlockSessionBiometric();
      onSnapshotChange(next);
      onToast('已通过 Touch ID 解锁密码箱');
    } catch (err) {
      setNotice({
        title: '生物识别解锁未完成',
        message: formatUserVisibleError(err, '请改用主密码解锁'),
      });
    } finally {
      setBusyAuth(false);
    }
  };

  const handleLock = async () => {
    try {
      const next = await window.hostDesktop.vaultLock(false);
      onSnapshotChange(next);
      onToast('密码箱已锁定', 'neutral');
    } catch (err) {
      onToast(formatUserVisibleError(err, '锁定失败'), 'danger');
    }
  };

  const handleToggleReveal = async () => {
    if (!selectedItem) return;
    if (showSecretPassword) {
      setShowSecretPassword(false);
      setRevealed(null);
      return;
    }
    try {
      const sec = await window.hostDesktop.vaultRevealSecret(selectedItem.id);
      setRevealed(sec);
      setShowSecretPassword(true);
    } catch (err) {
      onToast(formatUserVisibleError(err, '读取密码失败'), 'danger');
    }
  };

  const handleCopyField = async (itemId: string, field: VaultCopyFieldKind, label: string) => {
    try {
      const res = await window.hostDesktop.vaultCopyField({ itemId, field });
      if (res.copied) {
        if (field === 'username') {
          onToast(`已复制${label}`);
        } else {
          const secs = snapshot?.settings.clipboardClearSeconds ?? 30;
          onToast(`已安全复制${label}（${secs} 秒后自动清空剪贴板）`);
        }
      }
    } catch (err) {
      onToast(formatUserVisibleError(err, `复制${label}失败`), 'danger');
    }
  };

  const openCreateModal = () => {
    const isAppFilter = filter === 'app';
    setItemForm({
      ...createEmptyForm(),
      ...(isAppFilter ? { category: 'app', categoryTouched: true } : {}),
    });
    setFormShowPassword(false);
    setFormMoreExpanded(isAppFilter);
    setAppQuery('');
    setAppDropdownOpen(false);
    setInlineRuleError(null);
    setItemModalOpen(true);
  };

  const openEditModal = async (item: VaultItemSummary) => {
    try {
      const sec = await window.hostDesktop.vaultRevealSecret(item.id);
      const firstApp = item.apps[0];
      const nextAppId = firstApp?.appIdentifier ?? '';
      const nextAppName = firstApp?.displayName || nextAppId;
      const hasMoreValues = Boolean(
        item.category !== 'web' ||
        nextAppId ||
        firstApp?.windowTitleContains ||
        sec.totpSecret ||
        sec.notes ||
        (item.autoTypeSequence && item.autoTypeSequence !== DEFAULT_AUTO_TYPE),
      );
      setItemForm({
        id: item.id,
        title: item.title,
        username: item.username,
        password: sec.password,
        url: item.urls[0]?.url ?? '',
        extraUrls: item.urls.slice(1),
        firstUrlMatchMode: item.urls[0]?.matchMode ?? 'origin',
        category: item.category,
        categoryTouched: true, // Preserve existing category even when collapsed!
        appIdentifier: nextAppId,
        appDisplayName: nextAppName,
        windowTitleContains: firstApp?.windowTitleContains ?? '',
        extraApps: item.apps.slice(1),
        firstAppPlatform: firstApp?.platform,
        firstAppDisplayName: firstApp?.displayName,
        totpSecret: sec.totpSecret ?? '',
        autoTypeSequence: item.autoTypeSequence || DEFAULT_AUTO_TYPE,
        notes: sec.notes,
        tags: [...item.tags],
        agentAccess: item.agentAccess ?? 'inherit',
      });
      setAppQuery(nextAppName);
      setAppDropdownOpen(false);
      setFormShowPassword(false); // Masked by default on edit too
      setFormMoreExpanded(hasMoreValues);
      setInlineRuleError(null);
      setItemModalOpen(true);
    } catch (err) {
      onToast(formatUserVisibleError(err, '读取条目失败'), 'danger');
    }
  };

  const handleInlineGenerate = async () => {
    setInlineRuleError(null);
    try {
      const res = await window.hostDesktop.vaultGeneratePassword({
        length: Math.min(64, Math.max(8, inlineLen)),
        uppercase: inlineUpper,
        lowercase: inlineLower,
        digits: inlineDigits,
        symbols: inlineSymbols,
        excludeAmbiguous: inlineNoAmb,
      });
      setItemForm((prev) => ({ ...prev, password: res.password }));
      setFormStrength(res.strength);
    } catch (err) {
      setInlineRuleError(formatUserVisibleError(err, '请至少勾选一种字符类型'));
    }
  };

  const handleSaveItem = async () => {
    const title = itemForm.title.trim();
    if (!title) {
      setNotice({ title: '缺少必填项', message: '请填写条目名称。' });
      return;
    }
    setFormSaving(true);
    try {
      const cleanUrl = itemForm.url.trim();
      const cleanApp = itemForm.appIdentifier.trim();
      const effectiveCategory: VaultItemCategory = itemForm.categoryTouched
        ? itemForm.category
        : cleanApp && !cleanUrl
          ? 'app'
          : 'web';
      const payload: VaultUpsertItemInputDto = {
        ...(itemForm.id ? { id: itemForm.id } : {}),
        category: effectiveCategory,
        title,
        username: itemForm.username.trim(),
        password: itemForm.password,
        totpSecret: itemForm.totpSecret.trim() || undefined,
        urls: [
          ...(cleanUrl
            ? [{ url: cleanUrl, matchMode: itemForm.firstUrlMatchMode || 'origin' }]
            : []),
          ...itemForm.extraUrls,
        ],
        apps: [
          ...(cleanApp
            ? [
                {
                  platform:
                    itemForm.firstAppPlatform ??
                    (window.hostDesktop.platform === 'win32' ? 'win32' : 'darwin'),
                  appIdentifier: cleanApp,
                  displayName:
                    itemForm.appDisplayName.trim() || itemForm.firstAppDisplayName || cleanApp,
                  windowTitleContains: itemForm.windowTitleContains.trim() || undefined,
                },
              ]
            : []),
          ...itemForm.extraApps,
        ],
        autoTypeSequence: itemForm.autoTypeSequence.trim() || DEFAULT_AUTO_TYPE,
        notes: itemForm.notes.trim(),
        tags: itemForm.tags,
        agentAccess: itemForm.agentAccess,
      };
      const res = await window.hostDesktop.vaultUpsertItem(payload);
      onSnapshotChange(res.snapshot);
      setSelectedId(res.itemId);
      setRevealed(null);
      setShowSecretPassword(false);
      setItemModalOpen(false);
      onToast(itemForm.id ? '已更新并加密保存' : '已保存到本地密码箱');
    } catch (err) {
      setNotice({
        title: '保存失败',
        message: formatUserVisibleError(err, '保存条目失败'),
      });
    } finally {
      setFormSaving(false);
    }
  };

  const handleDeleteOrPurge = (item: VaultItemSummary) => {
    if (item.deletedAt) {
      setNotice({
        title: '彻底删除条目？',
        message: `将永久移除「${item.title}」，该操作无法撤销。`,
        confirmLabel: '永久删除',
        onConfirm: () => {
          void window.hostDesktop
            .vaultPurgeItem(item.id)
            .then((next) => {
              onSnapshotChange(next);
              onToast('已永久删除', 'neutral');
            })
            .catch((err) => onToast(formatUserVisibleError(err, '删除失败'), 'danger'));
        },
      });
      return;
    }
    setNotice({
      title: '移入回收站？',
      message: `条目「${item.title}」将移入回收站，不再参与自动回填，可随时恢复。`,
      confirmLabel: '移入回收站',
      onConfirm: () => {
        void window.hostDesktop
          .vaultDeleteItem(item.id)
          .then((next) => {
            onSnapshotChange(next);
            onToast('已移入回收站', 'neutral');
          })
          .catch((err) => onToast(formatUserVisibleError(err, '移入回收站失败'), 'danger'));
      },
    });
  };

  // ==================== COUNTS ====================
  const activeItems = (snapshot?.items ?? []).filter((i) => !i.deletedAt);
  const trashCount = (snapshot?.items ?? []).filter((i) => Boolean(i.deletedAt)).length;
  const healthCount =
    (snapshot?.health.weakIds.length ?? 0) + (snapshot?.health.reusedIds.length ?? 0);

  const categories: Array<{ id: VaultFilterKind; label: string; count: number; warn?: boolean }> = [
    { id: 'all', label: '全部', count: activeItems.length },
    { id: 'favorite', label: '收藏', count: activeItems.filter((i) => i.favorite).length },
    { id: 'web', label: '网站', count: activeItems.filter((i) => i.category === 'web').length },
    { id: 'app', label: '本地应用', count: activeItems.filter((i) => i.category === 'app').length },
    {
      id: 'secret',
      label: '密钥',
      count: activeItems.filter((i) => i.category === 'secret').length,
    },
    { id: 'health', label: '体检', count: healthCount, warn: healthCount > 0 },
    { id: 'trash', label: '回收站', count: trashCount },
  ];

  // ==================== RENDER ====================
  return (
    <div className="vault-page" data-page="password-vault">
      {/* Fixed-height Breadcrumb & Actions Bar (zero layout shift) */}
      <div className="ft-breadcrumb-bar">
        <div className="ft-breadcrumb">
          <button
            type="button"
            className="btn btn-sm"
            data-action="back-to-toolbox"
            onClick={onBackToToolbox}
          >
            ← 工具箱
          </button>
          <span className="ft-breadcrumb-sep">/</span>
          <span className="ft-breadcrumb-current">密码箱</span>
          {snapshot && (
            <span className={`pill ${snapshot.locked ? 'pill-neutral' : 'pill-success'}`}>
              {snapshot.locked ? '已锁定' : `已解锁 · ${snapshot.itemCount}`}
            </span>
          )}
        </div>
        <div className="ft-top-actions">
          {onTogglePin && (
            <button
              type="button"
              className={`btn btn-sm${pinned ? ' btn-primary' : ''}`}
              data-action="toggle-pin-password-vault"
              aria-pressed={pinned}
              onClick={onTogglePin}
            >
              {pinned ? '已固定到首页' : '固定到首页'}
            </button>
          )}
          <button
            type="button"
            className="btn btn-sm"
            data-testid="vault-open-generator-btn"
            onClick={() => setGenModalOpen(true)}
          >
            密码生成器
          </button>
          {snapshot && !snapshot.locked && (
            <>
              <button
                type="button"
                className="btn btn-sm"
                data-testid="vault-trigger-quickfill-btn"
                onClick={() => void window.hostDesktop.vaultTriggerQuickFill()}
              >
                快速回填
              </button>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                data-testid="vault-new-item-btn"
                onClick={openCreateModal}
              >
                + 新建条目
              </button>
              <button
                type="button"
                className="btn btn-sm"
                data-testid="vault-lock-btn"
                onClick={() => void handleLock()}
              >
                锁定
              </button>
            </>
          )}
          <button
            type="button"
            className="btn btn-sm"
            data-action="open-vault-settings"
            onClick={onOpenSettings}
          >
            安全设置
          </button>
        </div>
      </div>

      {/* STATE 1: FIRST-RUN INIT OR LOCKED */}
      {!snapshot || !snapshot.initialized || snapshot.locked ? (
        <div className="card vault-auth-card" data-testid="vault-auth-card">
          <div className="vault-auth-inner">
            <div className="vault-auth-icon" aria-hidden="true">
              🔒
            </div>
            <h2 className="vault-auth-title">
              {!snapshot?.initialized ? '创建本地密码箱' : '密码箱已锁定'}
            </h2>
            <p className="vault-auth-desc">
              {!snapshot?.initialized
                ? '使用主密码在本地进行 scrypt + AES-256-GCM 零知识加密，主密钥永不上传、永不落盘。'
                : '请输入主密码解锁密码箱；冷启动始终验证主密码，确保本机离线安全。'}
            </p>

            {!snapshot?.initialized ? (
              <form
                className="vault-auth-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleInitialize();
                }}
              >
                <input
                  type="password"
                  className="vault-input"
                  data-testid="vault-init-password"
                  placeholder="设置主密码（至少 8 位）"
                  value={masterInput}
                  onChange={(e) => setMasterInput(e.target.value)}
                  autoFocus
                />
                {masterStrength && (
                  <div className="vault-strength-line">
                    <span>强度：{masterStrength.label}</span>
                    <span>预计破解：{masterStrength.crackTimeLabel}</span>
                  </div>
                )}
                <input
                  type="password"
                  className="vault-input"
                  data-testid="vault-init-confirm"
                  placeholder="再次确认主密码"
                  value={masterConfirm}
                  onChange={(e) => setMasterConfirm(e.target.value)}
                />
                <button
                  type="submit"
                  className="btn btn-primary"
                  data-testid="vault-init-submit"
                  disabled={busyAuth || masterInput.length < 8}
                >
                  {busyAuth ? '正在加密创建…' : '创建并解锁密码箱'}
                </button>
              </form>
            ) : (
              <form
                className="vault-auth-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleUnlock();
                }}
              >
                {snapshot.canBiometricReunlock && (
                  <button
                    type="button"
                    className="btn btn-primary"
                    data-testid="vault-touchid-unlock-btn"
                    disabled={busyAuth}
                    onClick={() => void handleBiometricUnlock()}
                  >
                    使用 Touch ID 快捷解锁
                  </button>
                )}
                <div className="vault-unlock-row">
                  <input
                    type="password"
                    className="vault-input"
                    data-testid="vault-unlock-password"
                    placeholder="输入主密码解锁"
                    value={masterInput}
                    onChange={(e) => setMasterInput(e.target.value)}
                    autoFocus
                  />
                  <button
                    type="submit"
                    className="btn btn-primary"
                    data-testid="vault-unlock-submit"
                    disabled={busyAuth || !masterInput}
                  >
                    {busyAuth ? '解锁中…' : '解锁'}
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      ) : (
        /* STATE 2: UNLOCKED COMPACT WORKSPACE (NARROW CATEGORIES + NARROW 2-LINE LIST + DETAIL) */
        <div className="vault-workspace" data-testid="vault-workspace">
          {/* Compact Category Filter Strip / Narrow Rail */}
          <nav className="vault-cat-rail" aria-label="密码箱分类">
            {categories.map((cat) => (
              <button
                key={cat.id}
                type="button"
                data-vault-cat={cat.id}
                className={`vault-cat-btn${filter === cat.id ? ' is-active' : ''}`}
                onClick={() => setFilter(cat.id)}
              >
                <span className="vault-cat-label">{cat.label}</span>
                <span className={`vault-cat-count${cat.warn ? ' is-warn' : ''}`}>{cat.count}</span>
              </button>
            ))}
          </nav>

          {/* Narrow Compact 2-Line List Pane */}
          <div className="vault-list-pane" data-testid="vault-list-pane">
            <div className="vault-search-box">
              <input
                type="search"
                className="vault-search-input"
                data-testid="vault-search-input"
                placeholder="搜索平台、网址、App 或账号…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
            <div className="vault-entry-list" data-testid="vault-entry-list">
              {filteredItems.length === 0 ? (
                <div className="vault-empty-list">
                  {activeItems.length === 0
                    ? '暂无密码条目，点击右上角「+ 新建条目」开始保存。'
                    : '未找到匹配的条目。'}
                </div>
              ) : (
                filteredItems.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    data-testid={`vault-row-${item.id}`}
                    className={`vault-entry-row${selectedId === item.id ? ' is-selected' : ''}`}
                    onClick={() => {
                      setSelectedId(item.id);
                      setRevealed(null);
                      setShowSecretPassword(false);
                    }}
                  >
                    <span className={`vault-entry-monogram is-${item.category}`} aria-hidden="true">
                      {(item.title[0] || '?').toUpperCase()}
                    </span>
                    <span className="vault-entry-lines">
                      <span className="vault-entry-line1">
                        <span className="vault-entry-title">{item.title}</span>
                        <span className="vault-entry-dots">
                          {item.hasTotp && (
                            <span className="vault-dot is-totp" title="已启用 2FA" />
                          )}
                          {(item.isWeak || item.isReused) && (
                            <span className="vault-dot is-warn" title="弱密码或重复密码" />
                          )}
                          {item.favorite && (
                            <span className="vault-star" title="收藏">
                              ★
                            </span>
                          )}
                        </span>
                      </span>
                      <span className="vault-entry-line2">
                        {item.username ||
                          item.urls[0]?.url ||
                          item.apps[0]?.displayName ||
                          '无用户名'}
                      </span>
                    </span>
                  </button>
                ))
              )}
            </div>
          </div>

          {/* Detail Pane */}
          <div className="vault-detail-pane" data-testid="vault-detail-pane">
            {!selectedItem ? (
              <div className="vault-detail-empty">
                选择左侧条目查看详情，或点击右上角「+ 新建条目」添加新账号。
              </div>
            ) : (
              <>
                <div className="vault-detail-head">
                  <div className="vault-detail-title-wrap">
                    <h3 className="vault-detail-title">{selectedItem.title}</h3>
                    <div className="vault-detail-meta">
                      <span
                        className={`pill ${
                          selectedItem.isWeak || selectedItem.isReused
                            ? 'pill-warn'
                            : 'pill-success'
                        }`}
                      >
                        强度：{selectedItem.strengthLabel}
                        {selectedItem.isReused ? ' · 重复密码' : ''}
                      </span>
                      <span className="vault-detail-date">
                        更新于 {selectedItem.updatedAt.slice(0, 10)}
                      </span>
                    </div>
                  </div>
                  <div className="vault-detail-actions">
                    {!selectedItem.deletedAt ? (
                      <>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() =>
                            void window.hostDesktop
                              .vaultToggleFavorite(selectedItem.id)
                              .then(onSnapshotChange)
                          }
                        >
                          {selectedItem.favorite ? '★ 已收藏' : '☆ 收藏'}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          data-testid="vault-edit-item-btn"
                          onClick={() => void openEditModal(selectedItem)}
                        >
                          编辑
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          data-testid="vault-delete-item-btn"
                          onClick={() => handleDeleteOrPurge(selectedItem)}
                        >
                          删除
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          onClick={() =>
                            void window.hostDesktop
                              .vaultRestoreItem(selectedItem.id)
                              .then((next) => {
                                onSnapshotChange(next);
                                onToast('已从回收站恢复');
                              })
                          }
                        >
                          恢复
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => handleDeleteOrPurge(selectedItem)}
                        >
                          彻底删除
                        </button>
                      </>
                    )}
                  </div>
                </div>

                <div className="vault-detail-body">
                  {/* Username */}
                  <div className="vault-field-box">
                    <div className="vault-field-content">
                      <div className="vault-field-label">用户名 / 账号</div>
                      <div className="vault-field-value">{selectedItem.username || '—'}</div>
                    </div>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={!selectedItem.username}
                      onClick={() => void handleCopyField(selectedItem.id, 'username', '用户名')}
                    >
                      复制
                    </button>
                  </div>

                  {/* Password */}
                  <div className="vault-field-box">
                    <div className="vault-field-content">
                      <div className="vault-field-label">密码</div>
                      <div
                        className="vault-field-value is-mono"
                        data-testid="vault-detail-password"
                      >
                        {showSecretPassword && revealed
                          ? revealed.password || '（空）'
                          : selectedItem.hasPassword
                            ? '••••••••••••••••'
                            : '（未设置）'}
                      </div>
                    </div>
                    <div className="vault-field-btns">
                      <button
                        type="button"
                        className="btn btn-sm"
                        data-testid="vault-toggle-reveal-btn"
                        disabled={!selectedItem.hasPassword}
                        onClick={() => void handleToggleReveal()}
                      >
                        {showSecretPassword ? '隐藏' : '显示'}
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        data-testid="vault-copy-password-btn"
                        disabled={!selectedItem.hasPassword}
                        onClick={() => void handleCopyField(selectedItem.id, 'password', '密码')}
                      >
                        安全复制
                      </button>
                    </div>
                  </div>

                  {/* Live 2FA TOTP */}
                  {totp && (
                    <div className="vault-field-box is-totp">
                      <div className="vault-field-content">
                        <div className="vault-field-label">2FA 动态验证码 (TOTP)</div>
                        <div className="vault-totp-row">
                          <span className="vault-totp-code">{totp.formatted}</span>
                          <span className="pill pill-neutral">{totp.remainingSeconds}s</span>
                        </div>
                      </div>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => void handleCopyField(selectedItem.id, 'totp', '6 位验证码')}
                      >
                        复制验证码
                      </button>
                    </div>
                  )}

                  {/* Autofill Bindings */}
                  <div className="vault-field-box is-col">
                    <div className="vault-field-label">自动回填目标与序列</div>
                    {selectedItem.urls.length > 0 && (
                      <div className="vault-binding-line">
                        <span>网站：</span>
                        <code>{selectedItem.urls.map((u) => u.url).join(', ')}</code>
                      </div>
                    )}
                    {selectedItem.apps.length > 0 && (
                      <div className="vault-binding-line">
                        <span>本地应用：</span>
                        <code>
                          {selectedItem.apps
                            .map((a) => {
                              const base =
                                a.displayName && a.displayName !== a.appIdentifier
                                  ? `${a.displayName} (${a.appIdentifier})`
                                  : a.appIdentifier;
                              return a.windowTitleContains
                                ? `${base} [${a.windowTitleContains}]`
                                : base;
                            })
                            .join(', ')}
                        </code>
                      </div>
                    )}
                    <div className="vault-binding-line">
                      <span>回填序列：</span>
                      <code>{selectedItem.autoTypeSequence}</code>
                    </div>
                    {!selectedItem.deletedAt && (
                      <div
                        className="vault-binding-line"
                        style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}
                      >
                        <span>Agent / CLI 权限：</span>
                        <select
                          className="vault-input"
                          style={{ width: 'auto', padding: '2px 8px', fontSize: 12 }}
                          data-testid="vault-detail-agent-access"
                          value={selectedItem.agentAccess ?? 'inherit'}
                          onChange={(e) => {
                            const nextAccess = e.target.value as VaultItemAgentAccess;
                            void window.hostDesktop
                              .vaultSetItemAgentAccess({
                                itemId: selectedItem.id,
                                agentAccess: nextAccess,
                              })
                              .then((next) => {
                                onSnapshotChange(next);
                                onToast('已更新该条目的 Agent / CLI 权限');
                              })
                              .catch((err) =>
                                onToast(formatUserVisibleError(err, '更新权限失败'), 'danger'),
                              );
                          }}
                        >
                          <option value="inherit">
                            跟随全局（盲填:{selectedItem.effectiveBlindAccess} / 命令:
                            {selectedItem.effectiveProcessAccess}）
                          </option>
                          <option value="ask">每次弹窗确认</option>
                          <option value="allow-blind">允许盲填（fill-web / type）</option>
                          <option value="allow-all">完全允许（含 run / pipe，高风险）</option>
                          <option value="deny">禁止 Agent 访问</option>
                        </select>
                        <button
                          type="button"
                          className="btn btn-sm"
                          data-testid="vault-copy-ref-btn"
                          onClick={() => {
                            void navigator.clipboard
                              .writeText(`ahvault://${selectedItem.id}/password`)
                              .then(() => onToast('已复制安全占位引用（不含明文密码）'))
                              .catch(() => onToast('复制引用失败', 'danger'));
                          }}
                        >
                          复制引用 ID
                        </button>
                      </div>
                    )}
                  </div>

                  {selectedItem.notesPreview && (
                    <div className="vault-field-box is-col">
                      <div className="vault-field-label">备注</div>
                      <div className="vault-notes-text">
                        {showSecretPassword && revealed
                          ? revealed.notes
                          : selectedItem.notesPreview}
                      </div>
                    </div>
                  )}

                  {selectedItem.passwordHistoryCount > 0 && (
                    <div className="vault-history-note">
                      历史密码记录：{selectedItem.passwordHistoryCount} 条（点上方「显示」可核查）
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* ==================== MODAL: CREATE / EDIT ITEM ==================== */}
      {itemModalOpen && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={itemForm.id ? '编辑密码条目' : '新建密码条目'}
          data-testid="vault-item-modal"
          onClick={(e) => {
            if (e.target === e.currentTarget) setItemModalOpen(false);
          }}
        >
          <div className="modal-panel vault-modal-panel">
            <div className="modal-header">
              <h3 className="modal-title">{itemForm.id ? '编辑密码条目' : '新建密码条目'}</h3>
              <button type="button" className="btn btn-sm" onClick={() => setItemModalOpen(false)}>
                取消
              </button>
            </div>
            <div className="modal-body vault-form-body">
              <label className="vault-form-field">
                <span>名称 *</span>
                <input
                  type="text"
                  className="vault-input"
                  data-testid="vault-form-title"
                  placeholder="如：GitHub / 生产数据库"
                  value={itemForm.title}
                  onChange={(e) => setItemForm((p) => ({ ...p, title: e.target.value }))}
                  autoFocus
                />
              </label>

              <label className="vault-form-field">
                <span>用户名 / 账号</span>
                <input
                  type="text"
                  className="vault-input"
                  data-testid="vault-form-username"
                  placeholder="name@company.com"
                  value={itemForm.username}
                  onChange={(e) => setItemForm((p) => ({ ...p, username: e.target.value }))}
                />
              </label>

              {/* Password (masked by default) + Direct Inline Rule Generator BELOW */}
              <div className="vault-form-field">
                <div className="vault-form-label-row">
                  <span>密码</span>
                  {formStrength && (
                    <span className="vault-strength-inline">
                      强度：{formStrength.label}（{formStrength.entropyBits} bits）
                    </span>
                  )}
                </div>
                <div className="vault-password-input-row">
                  <input
                    type={formShowPassword ? 'text' : 'password'}
                    className="vault-input is-mono"
                    data-testid="vault-form-password"
                    placeholder="输入密码或使用下方规则直接随机生成"
                    value={itemForm.password}
                    onChange={(e) => setItemForm((p) => ({ ...p, password: e.target.value }))}
                  />
                  <button
                    type="button"
                    className="btn btn-sm"
                    data-testid="vault-form-toggle-mask"
                    onClick={() => setFormShowPassword((v) => !v)}
                  >
                    {formShowPassword ? '隐藏' : '显示'}
                  </button>
                </div>

                {/* Inline Rule Bar + Direct Random Generate Button */}
                <div className="vault-inline-gen" data-testid="vault-inline-generator">
                  <label className="vault-inline-len">
                    <span>长度</span>
                    <input
                      type="number"
                      min={8}
                      max={64}
                      value={inlineLen}
                      data-testid="vault-inline-len"
                      onChange={(e) =>
                        setInlineLen(Math.min(64, Math.max(8, Number(e.target.value) || 20)))
                      }
                    />
                  </label>
                  <label className="vault-inline-check">
                    <input
                      type="checkbox"
                      checked={inlineUpper}
                      onChange={(e) => setInlineUpper(e.target.checked)}
                    />
                    A-Z
                  </label>
                  <label className="vault-inline-check">
                    <input
                      type="checkbox"
                      checked={inlineLower}
                      onChange={(e) => setInlineLower(e.target.checked)}
                    />
                    a-z
                  </label>
                  <label className="vault-inline-check">
                    <input
                      type="checkbox"
                      checked={inlineDigits}
                      onChange={(e) => setInlineDigits(e.target.checked)}
                    />
                    0-9
                  </label>
                  <label className="vault-inline-check">
                    <input
                      type="checkbox"
                      checked={inlineSymbols}
                      onChange={(e) => setInlineSymbols(e.target.checked)}
                    />
                    符号
                  </label>
                  <label className="vault-inline-check">
                    <input
                      type="checkbox"
                      checked={inlineNoAmb}
                      onChange={(e) => setInlineNoAmb(e.target.checked)}
                    />
                    去易混
                  </label>
                  <button
                    type="button"
                    className="btn btn-sm vault-inline-gen-btn"
                    data-testid="vault-inline-generate-btn"
                    onClick={() => void handleInlineGenerate()}
                  >
                    随机生成
                  </button>
                </div>
                {inlineRuleError && <div className="vault-inline-error">{inlineRuleError}</div>}
              </div>

              <label className="vault-form-field">
                <span>网站域名（可选，用于浏览器自动回填）</span>
                <input
                  type="text"
                  className="vault-input"
                  data-testid="vault-form-url"
                  placeholder="https://github.com"
                  value={itemForm.url}
                  onChange={(e) => setItemForm((p) => ({ ...p, url: e.target.value }))}
                />
              </label>

              {/* Expandable More Options (clean "展开更多选项" / "收起更多选项" trigger) */}
              <details
                className="vault-more-details"
                data-testid="vault-form-more-details"
                open={formMoreExpanded}
                onToggle={(e) => setFormMoreExpanded(e.currentTarget.open)}
              >
                <summary className="vault-more-summary">
                  <span className="vault-more-title">
                    {formMoreExpanded ? '收起更多选项' : '展开更多选项'}
                  </span>
                  <span className="vault-more-meta">
                    <span className="vault-more-meta-text">
                      分类 · 本地应用 · 2FA · 回填序列 · 备注
                    </span>
                    <span
                      className={`vault-more-chevron${formMoreExpanded ? ' is-open' : ''}`}
                      aria-hidden="true"
                    >
                      ▾
                    </span>
                  </span>
                </summary>
                <div className="vault-more-body">
                  <label className="vault-form-field">
                    <span>分类</span>
                    <select
                      className="vault-input"
                      data-testid="vault-form-category"
                      value={itemForm.category}
                      onChange={(e) =>
                        setItemForm((p) => ({
                          ...p,
                          category: e.target.value as VaultItemCategory,
                          categoryTouched: true,
                        }))
                      }
                    >
                      <option value="web">网站账号</option>
                      <option value="app">本地应用</option>
                      <option value="secret">安全笔记 / API 密钥</option>
                    </select>
                  </label>
                  <div className="vault-form-field">
                    <span>关联本地 App</span>
                    <div className="vault-app-picker" data-testid="vault-local-app-picker">
                      {itemForm.appIdentifier && (
                        <div className="vault-app-selected">
                          <div className="vault-app-selected-info">
                            <span className="vault-app-selected-name">
                              {itemForm.appDisplayName || itemForm.appIdentifier}
                            </span>
                            {itemForm.appDisplayName &&
                              itemForm.appDisplayName !== itemForm.appIdentifier && (
                                <span className="vault-app-selected-id">
                                  {itemForm.appIdentifier}
                                </span>
                              )}
                          </div>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => {
                              setItemForm((p) => ({
                                ...p,
                                appIdentifier: '',
                                appDisplayName: '',
                              }));
                              setAppQuery('');
                            }}
                          >
                            清除
                          </button>
                        </div>
                      )}
                      <div className="vault-app-picker-bar">
                        <input
                          type="text"
                          className="vault-input"
                          data-testid="vault-form-app"
                          placeholder={
                            loadingInstalledApps
                              ? '正在扫描本机已安装应用…'
                              : '搜索选择本机已安装 App，或手动输入标识'
                          }
                          value={appQuery}
                          onFocus={() => setAppDropdownOpen(true)}
                          onBlur={() => setAppDropdownOpen(false)}
                          onChange={(e) => {
                            const val = e.target.value;
                            setAppQuery(val);
                            setAppDropdownOpen(true);
                            const exact = installedApps.find(
                              (a) =>
                                a.displayName.toLowerCase() === val.trim().toLowerCase() ||
                                a.appIdentifier.toLowerCase() === val.trim().toLowerCase(),
                            );
                            if (exact) {
                              setItemForm((p) => ({
                                ...p,
                                appIdentifier: exact.appIdentifier,
                                appDisplayName: exact.displayName,
                              }));
                            } else {
                              setItemForm((p) => ({
                                ...p,
                                appIdentifier: val.trim(),
                                appDisplayName: val.trim(),
                              }));
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="btn btn-sm"
                          data-testid="vault-pick-local-app-btn"
                          onClick={() => void handlePickLocalAppDialog()}
                        >
                          选择应用…
                        </button>
                      </div>
                      {appDropdownOpen && (
                        <div className="vault-app-dropdown" data-testid="vault-local-app-dropdown">
                          {filteredLocalApps.length === 0 ? (
                            <div className="vault-app-dropdown-empty">
                              {loadingInstalledApps
                                ? '正在读取本机应用列表…'
                                : '未找到匹配应用，可点右侧「选择应用…」从系统选取'}
                            </div>
                          ) : (
                            filteredLocalApps.map((appOption) => (
                              <button
                                key={appOption.appIdentifier}
                                type="button"
                                className={`vault-app-option${
                                  itemForm.appIdentifier.toLowerCase() ===
                                  appOption.appIdentifier.toLowerCase()
                                    ? ' is-active'
                                    : ''
                                }`}
                                onMouseDown={(ev) => {
                                  // Prevent input blur before selection completes
                                  ev.preventDefault();
                                  handleSelectLocalApp(appOption);
                                }}
                              >
                                <span className="vault-app-option-name">
                                  {appOption.displayName}
                                </span>
                                <span className="vault-app-option-id">
                                  {appOption.appIdentifier}
                                </span>
                              </button>
                            ))
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                  <label className="vault-form-field">
                    <span>窗口标题匹配词（可选）</span>
                    <input
                      type="text"
                      className="vault-input"
                      placeholder="用于区分同一应用内不同登录窗"
                      value={itemForm.windowTitleContains}
                      onChange={(e) =>
                        setItemForm((p) => ({ ...p, windowTitleContains: e.target.value }))
                      }
                    />
                  </label>
                  <label className="vault-form-field">
                    <span>2FA / TOTP 密钥（支持 otpauth:// 或 Base32）</span>
                    <input
                      type="text"
                      className="vault-input is-mono"
                      data-testid="vault-form-totp"
                      placeholder="留空则不启用"
                      value={itemForm.totpSecret}
                      onChange={(e) => setItemForm((p) => ({ ...p, totpSecret: e.target.value }))}
                    />
                  </label>
                  <label className="vault-form-field">
                    <span>自动回填序列（默认不自动按回车）</span>
                    <input
                      type="text"
                      className="vault-input is-mono"
                      data-testid="vault-form-autotype"
                      value={itemForm.autoTypeSequence}
                      onChange={(e) =>
                        setItemForm((p) => ({ ...p, autoTypeSequence: e.target.value }))
                      }
                    />
                  </label>
                  <label className="vault-form-field">
                    <span>Agent / CLI 访问权限</span>
                    <select
                      className="vault-input"
                      data-testid="vault-form-agent-access"
                      value={itemForm.agentAccess}
                      onChange={(e) =>
                        setItemForm((p) => ({
                          ...p,
                          agentAccess: e.target.value as VaultItemAgentAccess,
                        }))
                      }
                    >
                      <option value="inherit">跟随全局密码箱 CLI 设置（默认）</option>
                      <option value="ask">每次弹窗确认</option>
                      <option value="allow-blind">允许盲填（Chrome 直填 / 原生盲打）</option>
                      <option value="allow-all">完全允许（含受控命令 run / pipe，高风险）</option>
                      <option value="deny">禁止 Agent 与 CLI 访问</option>
                    </select>
                  </label>
                  <label className="vault-form-field">
                    <span>备注</span>
                    <textarea
                      className="vault-input"
                      rows={2}
                      data-testid="vault-form-notes"
                      placeholder="可选备注信息…"
                      value={itemForm.notes}
                      onChange={(e) => setItemForm((p) => ({ ...p, notes: e.target.value }))}
                    />
                  </label>
                </div>
              </details>
            </div>
            <div className="modal-footer">
              <button type="button" className="btn" onClick={() => setItemModalOpen(false)}>
                取消
              </button>
              <button
                type="button"
                className="btn btn-primary"
                data-testid="vault-form-save-btn"
                disabled={formSaving}
                onClick={() => void handleSaveItem()}
              >
                {formSaving ? '保存中…' : '保存'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ==================== MODAL: STANDALONE PASSWORD GENERATOR ==================== */}
      {genModalOpen && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="独立密码生成器"
          data-testid="vault-generator-modal"
          onClick={(e) => {
            if (e.target === e.currentTarget) setGenModalOpen(false);
          }}
        >
          <div className="modal-panel vault-modal-panel">
            <div className="modal-header">
              <h3 className="modal-title">强密码生成器</h3>
              <button type="button" className="btn btn-sm" onClick={() => setGenModalOpen(false)}>
                关闭
              </button>
            </div>
            <div className="modal-body vault-form-body">
              <div className="ft-subtabs" role="tablist">
                <button
                  type="button"
                  className={`ft-subtab${genMode === 'random' ? ' is-active' : ''}`}
                  onClick={() => setGenMode('random')}
                >
                  随机强密码
                </button>
                <button
                  type="button"
                  className={`ft-subtab${genMode === 'phrase' ? ' is-active' : ''}`}
                  onClick={() => setGenMode('phrase')}
                >
                  易记词组 (Passphrase)
                </button>
              </div>

              <div className="vault-gen-preview">
                <div className="vault-gen-output" data-testid="vault-gen-output">
                  {genOutput || '—'}
                </div>
                {genStrength && (
                  <div className="vault-strength-line">
                    <span>
                      强度：{genStrength.label}（{genStrength.entropyBits} bits）
                    </span>
                    <span>预计破解：{genStrength.crackTimeLabel}</span>
                  </div>
                )}
                {genError && <div className="vault-inline-error">{genError}</div>}
              </div>

              {genMode === 'random' ? (
                <div className="vault-gen-controls">
                  <div className="vault-range-row">
                    <span>长度：{genLen} 位</span>
                    <input
                      type="range"
                      min={8}
                      max={64}
                      value={genLen}
                      onChange={(e) => setGenLen(Number(e.target.value))}
                    />
                  </div>
                  <div className="vault-check-grid">
                    <label>
                      <input
                        type="checkbox"
                        checked={genUpper}
                        onChange={(e) => setGenUpper(e.target.checked)}
                      />
                      大写字母 (A-Z)
                    </label>
                    <label>
                      <input
                        type="checkbox"
                        checked={genLower}
                        onChange={(e) => setGenLower(e.target.checked)}
                      />
                      小写字母 (a-z)
                    </label>
                    <label>
                      <input
                        type="checkbox"
                        checked={genDigits}
                        onChange={(e) => setGenDigits(e.target.checked)}
                      />
                      数字 (0-9)
                    </label>
                    <label>
                      <input
                        type="checkbox"
                        checked={genSymbols}
                        onChange={(e) => setGenSymbols(e.target.checked)}
                      />
                      特殊符号 (!@#$)
                    </label>
                    <label className="is-wide">
                      <input
                        type="checkbox"
                        checked={genNoAmb}
                        onChange={(e) => setGenNoAmb(e.target.checked)}
                      />
                      排除易混淆字符（0、O、1、l、I）
                    </label>
                  </div>
                </div>
              ) : (
                <div className="vault-gen-controls">
                  <div className="vault-range-row">
                    <span>词数：{genWords} 个词</span>
                    <input
                      type="range"
                      min={3}
                      max={8}
                      value={genWords}
                      onChange={(e) => setGenWords(Number(e.target.value))}
                    />
                  </div>
                  <div className="vault-check-grid">
                    <label>
                      <input
                        type="checkbox"
                        checked={genPhraseCap}
                        onChange={(e) => setGenPhraseCap(e.target.checked)}
                      />
                      首字母大写
                    </label>
                    <label>
                      <input
                        type="checkbox"
                        checked={genPhraseNum}
                        onChange={(e) => setGenPhraseNum(e.target.checked)}
                      />
                      附加随机数字
                    </label>
                  </div>
                </div>
              )}
            </div>
            <div className="modal-footer">
              <button
                type="button"
                className="btn"
                onClick={() => void refreshStandaloneGenerator()}
              >
                重新生成
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={!genOutput}
                onClick={async () => {
                  await window.hostDesktop.copyTextToClipboard(genOutput);
                  onToast('已复制生成的强密码');
                  setGenModalOpen(false);
                }}
              >
                复制密码
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Fixed floating clipboard countdown pill (zero layout shift across all toolbar widths) */}
      {clipboardRemaining > 0 && (
        <div className="vault-clip-floating">
          <button
            type="button"
            className="btn btn-sm vault-clip-pill"
            data-testid="vault-clipboard-pill"
            title="点击立即清空剪贴板"
            onClick={() => void window.hostDesktop.vaultClearClipboardNow()}
          >
            剪贴板 {clipboardRemaining}s · 清空
          </button>
        </div>
      )}

      {/* Serialized NoticeDialog */}
      {notice && (
        <NoticeDialog
          title={notice.title}
          onDismiss={() => setNotice(null)}
          actions={
            notice.onConfirm ? (
              <>
                <button type="button" className="btn" onClick={() => setNotice(null)}>
                  取消
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => {
                    const fn = notice.onConfirm;
                    setNotice(null);
                    fn?.();
                  }}
                >
                  {notice.confirmLabel ?? '确认'}
                </button>
              </>
            ) : undefined
          }
        >
          {notice.message}
        </NoticeDialog>
      )}
    </div>
  );
}
