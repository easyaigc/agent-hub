import { serviceStatus } from './component-versions.js';
import { useRef, useState } from 'react';
import type { LocalInstallationDto } from '../../shared/ipc-contract.js';
import agentHubBrandIcon from '../assets/agent-hub-icon.png';
import { SidebarIcon } from './SidebarIcon.js';
import { SidebarUpdateControl, type SidebarUpdateProps } from './SidebarUpdateControl.js';

export type NavTab =
  | 'overview'
  | 'service'
  | 'discovery'
  | 'authorization'
  | 'schedules'
  | 'events'
  | 'toolbox'
  | 'settings';

const settingsGroups = [
  {
    title: '应用',
    items: [
      {
        id: 'general',
        icon: 'settings',
        label: '常规',
        keywords: '设置 登录 自启 自动启动 本机服务 监听 后台 配置文件',
      },
      {
        id: 'fileTransfer',
        icon: 'fileTransfer',
        label: '文件互传',
        keywords: '文件 互传 保存 位置 目录 文件夹 下载 接收 路径',
      },
      {
        id: 'passwordVault',
        icon: 'passwordVault',
        label: '密码箱',
        keywords: '密码 密码箱 安全 锁定 回填 自动回填 浏览器 扩展 快捷键 导入 备份 2FA TOTP',
      },
      {
        id: 'updates',
        icon: 'updates',
        label: '版本与更新',
        keywords: '检查 下载 升级 安装 CLI Host 桌面管理器 版本号',
      },
    ],
  },
  {
    title: '派单',
    items: [
      {
        id: 'models',
        icon: 'models',
        label: '默认模型',
        keywords: '推理强度 目录 Codex Antigravity EasyWork',
      },
      {
        id: 'rules',
        icon: 'rules',
        label: '生效规则',
        keywords: '优先级 已有会话 保护 定时任务 自动化',
      },
    ],
  },
] as const;
export type SettingsSection = (typeof settingsGroups)[number]['items'][number]['id'];

interface Props {
  tab: NavTab;
  onNavigate: (tab: NavTab) => void;
  section: SettingsSection;
  onSection: (next: SettingsSection) => void;
  installation: LocalInstallationDto | null;
  direct: boolean;
  counts: Record<
    'overview' | 'discovery' | 'authorization' | 'schedules' | 'events' | 'toolbox',
    number
  >;
  updates: SidebarUpdateProps;
}

function SettingsMenu({
  section,
  onSelect,
  onBack,
}: {
  section: SettingsSection;
  onSelect: (section: SettingsSection) => void;
  onBack: () => void;
}) {
  const [search, setSearch] = useState('');
  const query = search.trim().toLowerCase();
  const matches = settingsGroups
    .map(({ title, items }) => ({
      title,
      items: items.filter((item) =>
        [title, item.label, item.keywords].some((text) => text.toLowerCase().includes(query)),
      ),
    }))
    .filter((group) => group.items.length);

  return (
    <>
      <button type="button" className="nav-item sidebar-back" onClick={onBack}>
        <SidebarIcon name="back" />
        返回应用
      </button>
      <label className="sidebar-search">
        <SidebarIcon name="search" />
        <input
          type="search"
          placeholder="搜索设置"
          aria-label="搜索设置"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          onKeyDown={(event) => {
            const first = matches[0]?.items[0];
            if (event.key === 'Enter' && !event.nativeEvent.isComposing && first)
              onSelect(first.id);
          }}
        />
      </label>
      <nav className="sidebar-menus" aria-label="设置导航">
        {matches.map(({ title, items }) => (
          <div key={title} className="sidebar-nav" role="group" aria-label={title}>
            <div className="sidebar-group-title">{title}</div>
            {items.map(({ id, icon, label }) => (
              <button
                type="button"
                key={id}
                className="nav-item"
                data-settings-nav={id}
                aria-current={section === id ? 'location' : undefined}
                onClick={() => onSelect(id)}
              >
                <SidebarIcon name={icon} />
                {label}
              </button>
            ))}
          </div>
        ))}
        {!matches.length && (
          <div className="sidebar-group-title" role="status">
            未找到相关设置
          </div>
        )}
      </nav>
    </>
  );
}

function SidebarHost({
  installation,
  onOpen,
}: {
  installation: LocalInstallationDto | null;
  onOpen: () => void;
}) {
  const [label, tone] = installation ? serviceStatus[installation.state] : ['读取中…', 'warn'];
  const name = installation?.hostName || '本机 Host';
  const port = installation?.installed ? ':' + installation.httpPort : '';
  return (
    <button
      type="button"
      className="sidebar-host"
      onClick={onOpen}
      title={name + port + ' · 查看本机服务（关闭窗口保持后台运行）'}
    >
      <span className="sidebar-host-icon">
        <SidebarIcon name="service" />
        <span className={'dot dot-' + tone} />
      </span>
      <span className="sidebar-host-copy">
        <strong>{label}</strong>
        <span className="sidebar-host-address">
          <span>{name}</span>
          {port}
        </span>
      </span>
      <SidebarIcon name="next" />
    </button>
  );
}

export function Sidebar({
  tab,
  onNavigate,
  section,
  onSection,
  installation,
  direct,
  counts,
  updates,
}: Props) {
  const previousTab = useRef<NavTab>('overview');
  const menu: { id: NavTab; label: string; count?: number; countTitle?: string }[] = [
    { id: 'overview', label: '总览', count: counts.overview },
    { id: 'service', label: '本机服务' },
    { id: 'discovery', label: direct ? '局域网发现' : '设备发现', count: counts.discovery },
    { id: 'authorization', label: '授权管理', count: counts.authorization },
    {
      id: 'schedules',
      label: '自动化',
      count: counts.schedules,
      countTitle: `已启用 ${counts.schedules} 项自动化`,
    },
    { id: 'events', label: '事件订阅', count: counts.events },
    { id: 'toolbox', label: '工具箱', count: counts.toolbox },
    { id: 'settings', label: '设置' },
  ];

  const selectSection = (next: SettingsSection) => {
    if (tab !== 'settings') {
      previousTab.current = tab;
      onNavigate('settings');
    }
    onSection(next);
  };

  return (
    <aside className="sidebar" aria-label="侧栏">
      {window.hostDesktop.platform !== 'win32' && <div className="sidebar-drag-region" />}
      {tab === 'settings' ? (
        <SettingsMenu
          section={section}
          onSelect={selectSection}
          onBack={() => onNavigate(previousTab.current)}
        />
      ) : (
        <>
          <div className="sidebar-brand">
            <img src={agentHubBrandIcon} alt="" width={38} height={38} />
            <div>
              <div className="sidebar-brand-title">Agent Hub Host</div>
              <div className="sidebar-brand-sub">桌面管理器</div>
            </div>
          </div>
          <nav className="sidebar-nav sidebar-menus" aria-label="主导航">
            {menu.map(({ id, label, count, countTitle }) => (
              <button
                type="button"
                key={id}
                data-nav={id}
                className="nav-item"
                aria-current={tab === id ? 'page' : undefined}
                onClick={() => (id === 'settings' ? selectSection('general') : onNavigate(id))}
              >
                <SidebarIcon name={id} />
                {label}
                {count !== undefined && count > 0 && (
                  <span className="nav-badge" title={countTitle} aria-label={countTitle}>
                    {count}
                  </span>
                )}
              </button>
            ))}
          </nav>
        </>
      )}
      <div className="sidebar-footer">
        <SidebarHost installation={installation} onOpen={() => onNavigate('service')} />
        <div className="sidebar-update" role="group" aria-label="版本与更新">
          <SidebarUpdateControl {...updates} onShowVersion={() => selectSection('updates')} />
        </div>
      </div>
    </aside>
  );
}
