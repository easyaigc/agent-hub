import { existsSync } from 'node:fs';
import { join } from 'node:path';

const signingIdentity = process.env.MACOS_CODESIGN_IDENTITY;
const appleId = process.env.APPLE_ID;
const appleIdPassword = process.env.APPLE_APP_SPECIFIC_PASSWORD;
const appleTeamId = process.env.APPLE_TEAM_ID;

const nativeDir = join(import.meta.dirname, 'dist/native');
const windowsNativeDir = join(import.meta.dirname, 'dist/windows-native');
const companionBundleDir = join(import.meta.dirname, 'dist/companion');
const hostRuntimeBundleDir = join(import.meta.dirname, 'dist/host-runtime');
const vaultExtDir = join(import.meta.dirname, 'dist/vault-browser-extension');
const windowIconPng = join(import.meta.dirname, 'build/icon.png');
const windowIconIco = join(import.meta.dirname, 'build/icon.ico');
const extraResource = [
  ...(existsSync(join(nativeDir, 'nw-bonjour-browser'))
    ? [join(nativeDir, 'nw-bonjour-browser')]
    : []),
  ...(existsSync(join(nativeDir, 'vault-autofill-helper'))
    ? [join(nativeDir, 'vault-autofill-helper')]
    : []),
  ...(existsSync(join(nativeDir, 'agent-hub-vault-nm-proxy'))
    ? [join(nativeDir, 'agent-hub-vault-nm-proxy')]
    : []),
  ...(existsSync(windowsNativeDir) ? [windowsNativeDir] : []),
  ...(existsSync(companionBundleDir) ? [companionBundleDir] : []),
  ...(existsSync(hostRuntimeBundleDir) ? [hostRuntimeBundleDir] : []),
  ...(existsSync(vaultExtDir) ? [vaultExtDir] : []),
  ...(existsSync(windowIconPng) ? [windowIconPng] : []),
  ...(existsSync(windowIconIco) ? [windowIconIco] : []),
];

export default {
  packagerConfig: {
    name: 'Agent Hub Host Manager',
    executableName: 'AgentHubHostManager',
    icon: join(import.meta.dirname, 'build/icon'),
    appBundleId: 'com.bcai.agenthub.hostmanager',
    appCategoryType: 'public.app-category.developer-tools',
    asar: true,
    prune: false,
    extraResource,
    extendInfo: {
      NSLocalNetworkUsageDescription:
        'Agent Hub Host Manager 需要访问本地网络以发现并核验局域网内的 Agent Hub Host。',
      NSBonjourServices: ['_codex-host._tcp', '_easywork-host._tcp'],
      LSUIElement: false,
    },
    ...(signingIdentity
      ? {
          osxSign: {
            identity: signingIdentity,
            ...(process.env.CSC_KEYCHAIN ? { keychain: process.env.CSC_KEYCHAIN } : {}),
            optionsForFile: (filePath) => ({
              hardenedRuntime: true,
              entitlements: filePath.includes('.app/')
                ? join(import.meta.dirname, 'build/entitlements.mac.inherit.plist')
                : join(import.meta.dirname, 'build/entitlements.mac.plist'),
            }),
          },
        }
      : {}),
    ...(appleId && appleIdPassword && appleTeamId
      ? {
          osxNotarize: {
            appleId,
            appleIdPassword,
            teamId: appleTeamId,
          },
        }
      : {}),
    ignore: [
      /^\/src/,
      /^\/native/,
      /^\/dist\/host-runtime/,
      /^\/dist\/companion/,
      /^\/dist\/native/,
      /^\/dist\/windows-native/,
      /^\/tsconfig/,
      /^\/vite\.config/,
      /^\/forge\.config/,
      /^\/\.turbo/,
      /^\/out/,
    ],
  },
  rebuildConfig: {},
  makers: [
    {
      name: '@electron-forge/maker-dmg',
      platforms: ['darwin'],
      config: {
        format: 'ULFO',
      },
    },
    {
      name: '@electron-forge/maker-zip',
      platforms: ['darwin'],
    },
    {
      name: '@electron-forge/maker-squirrel',
      platforms: ['win32'],
      config: {
        name: 'AgentHubHostManager',
        authors: 'Hefei Bocui Artificial Intelligence Technology Co., Ltd.',
        description: 'Agent Hub Host Desktop Manager',
        setupIcon: join(import.meta.dirname, 'build/icon.ico'),
      },
    },
  ],
};
