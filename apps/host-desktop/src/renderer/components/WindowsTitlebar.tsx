import { WINDOWS_TITLEBAR_MENUS, type WindowsTitlebarMenu } from '../../shared/ipc-contract.js';

export function WindowsTitlebar() {
  return (
    <header className="windows-titlebar">
      <nav className="windows-titlebar-menu" aria-label="应用菜单">
        {(Object.keys(WINDOWS_TITLEBAR_MENUS) as WindowsTitlebarMenu[]).map((menu) => (
          <button
            key={menu}
            type="button"
            aria-haspopup="menu"
            onClick={(event) => {
              const { left, bottom } = event.currentTarget.getBoundingClientRect();
              void window.hostDesktop.openWindowsTitlebarMenu(menu, left, bottom);
            }}
          >
            {WINDOWS_TITLEBAR_MENUS[menu]}
          </button>
        ))}
      </nav>
    </header>
  );
}
