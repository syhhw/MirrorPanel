import {
  app,
  BrowserWindow,
  ipcMain,
  dialog,
  shell,
  clipboard,
  ClipboardItem,
  nativeImage,
  powerSaveBlocker,
  screen,
  nativeTheme,
  net,
  IpcMainInvokeEvent,
} from 'electron';
import { spawn } from 'node:child_process';
import { join, dirname } from 'node:path';
import {
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  mkdirSync,
  renameSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { Adb, Device, wifiAddress } from './adb';
import { MirrorSession, Quality, DEFAULT_QUALITY, quality, failureText } from './session';
import { Packet, validateControl } from './protocol';
import {
  accommodatedBounds,
  initialMirrorSize,
  parseDisplayRatio,
  RESIZE_SETTLE_MS,
  MIRROR_BARS,
  MIRROR_MIN_WIDTH,
} from './window-sizing';
import { Diagnostics } from './diagnostics';
import { ApkInstaller } from './apk-install';
import { FileSender, validateDroppedFiles } from './file-transfer';
import { findBySender } from './window-owner';
import { revealPanel } from './single-instance';
import { setLanguage, t } from './i18n';
import { downloadUpdate, pickUpdate, type Update } from './updater';

/** Appearance: follow Windows, or force light or dark. Applied through nativeTheme. */
type Theme = 'system' | 'light' | 'dark';
const THEMES: Theme[] = ['system', 'light', 'dark'];
type Settings = {
  alwaysOnTop: boolean;
  stayAwake: boolean;
  /** The phone acts as if a keyboard were plugged in, so its own on-screen keyboard stays hidden. */
  hidePhoneKeyboard: boolean;
  showSerial: boolean;
  language: 'pt' | 'en';
  theme: Theme;
  quality: Record<string, Quality>;
  nicknames: Record<string, string>;
  wifi: string[];
};
type Entry = {
  id: string;
  session: MirrorSession;
  window: BrowserWindow;
  frames: Set<number>;
  audioFrames: Set<number>;
  nextFrame: number;
  waitingKey: boolean;
  lastSync: number;
  requestedStop: boolean;
  rendererGone: boolean;
  attempt: number;
  awake?: string;
  finishPromise?: Promise<void>;
};
let panel: BrowserWindow;
let adb: Adb;
let resources: string;
let devices: Device[] = [];
let settings: Settings;
let settingsFile: string;
let polling = false,
  quitting = false,
  reopenAfterQuit = false;
let diagnostics: Diagnostics, installer: ApkInstaller, fileSender: FileSender;
let healthTimer: ReturnType<typeof setInterval>;
const startOperations = new Map<string, Promise<void>>();
/**
 * Mirror windows left open after their device dropped off (cable pulled, Wi-Fi lost). Once the
 * same device is listed ready on two refreshes in a row (a cable still settling flickers), the
 * mirror resumes in that window by itself. `tries` caps resumes that keep failing.
 */
const awaitingDevice = new Map<string, { ready: number; tries: number }>();
const MAX_RESUMES = 5;
/**
 * The phone's own stay-awake value, when a session could not put it back because the device
 * was gone. The next session reuses it instead of reading the value MirrorPanel set, and if
 * no session follows it goes back as soon as the device is listed again.
 */
const unrestoredAwake = new Map<string, string>();
const putAwake = (serial: string, value: string) =>
  adb
    .shell(
      serial,
      /^\d+$/.test(value)
        ? ['settings', 'put', 'global', 'stay_on_while_plugged_in', value]
        : ['settings', 'delete', 'global', 'stay_on_while_plugged_in'],
      4000,
    )
    .then(
      () => true,
      () => false,
    );
function awaitDevice(serial: string): void {
  awaitingDevice.set(serial, { ready: 0, tries: awaitingDevice.get(serial)?.tries ?? 0 });
}
const disconnectedMessage = () =>
  t(
    'Device disconnected. Mirroring resumes by itself once it is connected again.',
    'Aparelho desconectado. O espelhamento volta sozinho quando ele for reconectado.',
  );
const closeOrigins = new WeakMap<BrowserWindow, string>();
const diagnose = (event: string, data: Record<string, unknown> = {}) =>
  diagnostics?.write(event, data);
const sessions = new Map<string, Entry>();
// Windows outlive a failed connection; their controls must remain authorized.
const mirrorWindows = new Map<string, BrowserWindow>();
const videoRatios = new WeakMap<BrowserWindow, number>();
/** Screen shape of each device, so a new mirror window can open with its final size. */
const displayRatios = new Map<string, number>();
const ratioRequests = new Map<string, Promise<number | undefined>>();
function displayRatio(serial: string): Promise<number | undefined> {
  const known = displayRatios.get(serial);
  if (known) return Promise.resolve(known);
  let request = ratioRequests.get(serial);
  if (!request) {
    request = adb
      .shell(serial, ['wm', 'size'], 3000)
      .then((output) => {
        const ratio = parseDisplayRatio(output);
        if (ratio && !displayRatios.has(serial)) {
          displayRatios.set(serial, ratio);
          broadcast(); // the panel draws each phone with its screen's shape
        }
        return displayRatios.get(serial);
      })
      .catch(() => undefined)
      .finally(() => ratioRequests.delete(serial));
    ratioRequests.set(serial, request);
  }
  return request;
}
const logs: { time: string; message: string; level: string }[] = [];
const identity = new Map<string, string>();
/** Model as the maker writes it ("moto g(30)"); `adb devices -l` mangles it ("moto_g_30_"). */
const productModels = new Map<string, string>();
let blocker: number | undefined;
let pollTimer: ReturnType<typeof setInterval>;
let updateTimer: ReturnType<typeof setInterval>;
/** The release the update check found, and how much of it is downloaded once installing. */
let update: Update | undefined;
let updateProgress: number | null = null;
// Tests point the update check at a local server; nothing else can redirect it.
const updateTest = process.env.MIRRORPANEL_UPDATE_URL?.startsWith('http://127.0.0.1:')
  ? process.env.MIRRORPANEL_UPDATE_URL
  : undefined;
const RELEASES =
  updateTest ?? 'https://api.github.com/repos/syhhw/MirrorPanel/releases?per_page=20';
const DOWNLOADS = updateTest
  ? new URL(updateTest).origin + '/'
  : 'https://github.com/syhhw/MirrorPanel/releases/download/';
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Applies the phone keyboard preference to a running mirror; a session not mirroring yet gets it at start. */
function phoneKeyboard(entry: Entry): void {
  if (entry.session.state !== 'mirroring') return;
  try {
    entry.session.control({ type: 'phone-keyboard', hide: settings.hidePhoneKeyboard });
  } catch (e) {
    log(String(e), 'warn');
  }
}

function loadSettings(): void {
  settingsFile = join(app.getPath('userData'), 'settings.json');
  const defaults: Settings = {
    alwaysOnTop: false,
    stayAwake: true,
    hidePhoneKeyboard: true,
    showSerial: false,
    language: 'pt',
    theme: 'system',
    quality: {},
    nicknames: {},
    wifi: [],
  };
  settings = defaults;
  try {
    const saved = JSON.parse(readFileSync(settingsFile, 'utf8')) as Partial<Settings>;
    settings = {
      ...defaults,
      alwaysOnTop: saved.alwaysOnTop === true,
      stayAwake: saved.stayAwake !== false,
      hidePhoneKeyboard: saved.hidePhoneKeyboard !== false,
      showSerial: saved.showSerial === true,
      language: saved.language === 'en' ? 'en' : 'pt',
      theme: THEMES.includes(saved.theme as Theme) ? (saved.theme as Theme) : 'system',
      quality: {},
      nicknames: Object.fromEntries(
        Object.entries(saved.nicknames ?? {}).filter(
          ([, v]) => typeof v === 'string' && v.length <= 80,
        ),
      ),
      wifi: Array.isArray(saved.wifi)
        ? saved.wifi.filter((v) => {
            try {
              validateAddress(v);
              return true;
            } catch {
              return false;
            }
          })
        : [],
    };
    for (const [serial, value] of Object.entries(saved.quality ?? {})) {
      try {
        settings.quality[serial] = quality(value);
      } catch {
        /* Reject corrupt individual settings. */
      }
    }
  } catch {
    // Import compatible 1.x preferences once; never modify the Python settings file.
    // 1.x kept settings.json next to its exe, in the folder the installer reuses.
    const legacy = app.isPackaged
      ? join(dirname(process.execPath), 'settings.json')
      : join(app.getAppPath(), '..', 'settings.json');
    try {
      const old = JSON.parse(readFileSync(legacy, 'utf8')) as Record<string, unknown>;
      settings.alwaysOnTop = old.always_on_top === true;
      settings.stayAwake = old.stay_awake !== false;
      settings.language = old.language === 'en' ? 'en' : 'pt';
      if (old.nicknames && typeof old.nicknames === 'object')
        settings.nicknames = Object.fromEntries(
          Object.entries(old.nicknames).filter(([, v]) => typeof v === 'string' && v.length <= 80),
        );
    } catch {
      /* First launch has no prior settings. */
    }
  }
  setLanguage(settings.language);
  nativeTheme.themeSource = settings.theme;
}
function saveSettings(): void {
  mkdirSync(dirname(settingsFile), { recursive: true });
  writeFileSync(settingsFile + '.tmp', JSON.stringify(settings, null, 2));
  renameSync(settingsFile + '.tmp', settingsFile);
}
function log(message: string, level = 'info'): void {
  logs.push({ time: new Date().toLocaleTimeString(t('en-US', 'pt-BR')), message, level });
  if (logs.length > 300) logs.shift();
  broadcast();
}
function snapshot(): unknown {
  return {
    lifecycle: [...sessions.entries()].map(([serial, e]) => ({
      serial,
      id: e.id,
      windowId: e.window.id,
      attempt: e.attempt,
      requestedStop: e.requestedStop,
      ...e.session.stats(),
    })),
    devices: devices.map((d) => ({
      ...d,
      name: settings.nicknames[d.serial] || d.model,
      session: sessions.get(d.serial)?.session.state ?? null,
      recording: sessions.get(d.serial)?.session.recording?.path ?? null,
      quality: settings.quality[d.serial] ?? DEFAULT_QUALITY,
      ratio: displayRatios.get(d.serial) ?? null,
    })),
    logs,
    version: app.getVersion(),
    update: update ? { version: update.version, progress: updateProgress } : null,
    settings: {
      alwaysOnTop: settings.alwaysOnTop,
      stayAwake: settings.stayAwake,
      hidePhoneKeyboard: settings.hidePhoneKeyboard,
      showSerial: settings.showSerial,
      language: settings.language,
      theme: settings.theme,
    },
  };
}
function broadcast(): void {
  if (panel && !panel.isDestroyed()) panel.webContents.send('state', snapshot());
}
/** Asks GitHub for a newer release. Failures (offline, rate limit) only reach diagnostics. */
async function checkForUpdate(): Promise<void> {
  try {
    const response = await net.fetch(RELEASES, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'MirrorPanel/' + app.getVersion(),
      },
    });
    if (!response.ok) throw Error('HTTP ' + response.status);
    const found = pickUpdate(app.getVersion(), await response.json(), DOWNLOADS);
    diagnose('update-check', { found: found?.version ?? null });
    if (found && updateProgress === null && found.version !== update?.version) {
      update = found;
      broadcast();
    }
  } catch (e) {
    diagnose('update-check-failed', { message: failureText(e) });
  }
}
/** The panel's canvas colour (style.css --bg), painted natively before the page loads. */
const panelBackground = () => (nativeTheme.shouldUseDarkColors ? '#1B1E1F' : '#F3F4F4');
function secureWindow(options: Electron.BrowserWindowConstructorOptions): BrowserWindow {
  const window = new BrowserWindow({
    backgroundColor: panelBackground(),
    icon: join(__dirname, 'icon.png'),
    ...options,
    frame: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  const id = window.id,
    webContentsId = window.webContents.id;
  diagnose('window-created', { windowId: id, webContentsId });
  window.on('close', () =>
    diagnose('window-close', {
      windowId: id,
      origin: closeOrigins.get(window) ?? 'native-or-external',
      quitting,
    }),
  );
  window.on('closed', () => diagnose('window-closed', { windowId: id }));
  window.webContents.on('before-input-event', (_event, input) => {
    if (input.key === 'F4' && input.alt)
      diagnose('window-shortcut', { windowId: id, key: 'Alt+F4' });
  });
  if (process.platform === 'win32') {
    window.hookWindowMessage(0x0010, () => diagnose('wm-close', { windowId: id }));
    window.hookWindowMessage(0x0112, (wParam) => {
      const command = wParam.readUInt32LE() & 0xfff0;
      if ([0xf020, 0xf030, 0xf060, 0xf120].includes(command))
        diagnose('wm-system-command', { windowId: id, command });
    });
  }
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.webContents.session.setPermissionRequestHandler((_web, _permission, callback) =>
    callback(false),
  );
  return window;
}
function assertPanel(event: IpcMainInvokeEvent): void {
  if (event.sender !== panel.webContents)
    throw Error(t('Only the panel can do this', 'Ação restrita ao painel'));
}
function mirrorWindow(event: IpcMainInvokeEvent): { serial: string; window: BrowserWindow } {
  for (const [serial, window] of mirrorWindows)
    if (!window.isDestroyed() && window.webContents === event.sender) return { serial, window };
  throw Error(t('Unknown window', 'Janela desconhecida'));
}
function owner(event: IpcMainInvokeEvent): Entry {
  const entry = findBySender(sessions.values(), event.sender);
  if (!entry) throw Error(t('This window has no session', 'Janela sem sessão'));
  return entry;
}
function assertDevice(serial: unknown): string {
  if (
    typeof serial !== 'string' ||
    !devices.some((d) => d.serial === serial && d.state === 'device')
  )
    throw Error(
      t('Device is not authorized or connected', 'Aparelho não está autorizado ou conectado'),
    );
  return serial;
}
async function refresh(): Promise<void> {
  if (polling || quitting) return;
  polling = true;
  try {
    const found = await adb.devices();
    await Promise.all(
      found
        .filter((d) => d.state === 'device' && !identity.has(d.serial))
        .map(async (d) => {
          const [id, model] = await Promise.all([
            d.serial.startsWith('emulator-')
              ? d.serial
              : adb.shell(d.serial, ['getprop', 'ro.serialno']).catch(() => d.serial),
            adb.shell(d.serial, ['getprop', 'ro.product.model']).catch(() => ''),
          ]);
          identity.set(d.serial, !id || id === 'unknown' ? d.serial : id);
          if (model.trim()) productModels.set(d.serial, model.trim());
        }),
    );
    for (const device of found) device.model = productModels.get(device.serial) ?? device.model;
    const preferred = new Map<string, Device>();
    for (const device of found) {
      const id = identity.get(device.serial) ?? device.serial,
        other = preferred.get(id);
      if (
        !other ||
        sessions.has(device.serial) ||
        (!sessions.has(other.serial) && other.serial.includes(':') && !device.serial.includes(':'))
      )
        preferred.set(id, device);
    }
    devices = [...preferred.values()];
    for (const device of devices) if (device.state === 'device') void displayRatio(device.serial);
    broadcast();
    for (const [serial, wait] of awaitingDevice) {
      const window = mirrorWindows.get(serial);
      if (!window || window.isDestroyed()) {
        awaitingDevice.delete(serial);
        continue;
      }
      wait.ready = devices.some((d) => d.serial === serial && d.state === 'device')
        ? wait.ready + 1
        : 0;
      if (wait.ready >= 2 && !sessions.has(serial) && !startOperations.has(serial)) {
        wait.ready = 0;
        wait.tries++;
        log(t('Device reconnected; resuming ', 'Aparelho reconectado; retomando ') + serial);
        // Counts as a reconnect: if the link drops again mid-start, it goes back to waiting.
        void start(serial, 1);
      }
    }
    for (const [serial, value] of unrestoredAwake)
      if (
        devices.some((d) => d.serial === serial && d.state === 'device') &&
        !awaitingDevice.has(serial) &&
        !sessions.has(serial) &&
        !startOperations.has(serial)
      )
        void putAwake(serial, value).then((done) => done && unrestoredAwake.delete(serial));
  } catch (e) {
    log('ADB: ' + String(e), 'error');
  } finally {
    polling = false;
  }
}
function start(serial: string, attempt = 0, existing?: Entry): Promise<void> {
  const pending = startOperations.get(serial);
  if (pending) return pending;
  const operation = startSession(serial, attempt, existing).finally(() => {
    if (startOperations.get(serial) === operation) startOperations.delete(serial);
  });
  startOperations.set(serial, operation);
  return operation;
}
async function startSession(serial: string, attempt = 0, existing?: Entry): Promise<void> {
  if (
    existing &&
    (sessions.get(serial) !== existing || existing.requestedStop || existing.window.isDestroyed())
  )
    return;
  if (quitting) return;
  const active = sessions.get(serial);
  if (active && !existing) {
    if (active.requestedStop || active.window.isDestroyed()) {
      await active.session.stop();
      await finishEntry(serial, active);
    } else {
      active.window.restore();
      active.window.focus();
      return;
    }
  }
  const q = settings.quality[serial] ?? DEFAULT_QUALITY;
  const session = new MirrorSession(serial, q, adb, resources);
  const device = devices.find((d) => d.serial === serial);
  const previousWindow = existing?.window ?? mirrorWindows.get(serial);
  const fresh = !previousWindow || previousWindow.isDestroyed();
  // Open with the phone's shape instead of resizing when the first frame arrives.
  const ratio = fresh
    ? await Promise.race([displayRatio(serial), pause(1500).then(() => undefined)])
    : undefined;
  if (fresh && (quitting || sessions.has(serial))) return;
  const size = ratio ? initialMirrorSize(ratio, screen.getPrimaryDisplay().workArea) : undefined;
  const window = fresh
    ? secureWindow({
        width: size?.width ?? 440,
        height: size?.height ?? 850,
        useContentSize: Boolean(size),
        minWidth: MIRROR_MIN_WIDTH,
        minHeight: 200,
        title: settings.nicknames[serial] || device?.model || serial,
        alwaysOnTop: settings.alwaysOnTop,
        backgroundColor: '#151819', // the "connecting" cover (style.css .video-status)
        show: true,
      })
    : previousWindow!;
  if (fresh && ratio) videoRatios.set(window, ratio);
  mirrorWindows.set(serial, window);
  if (!existing) {
    window.restore();
    window.show();
  }
  const entry: Entry = {
    id: randomBytes(6).toString('hex'),
    session,
    window,
    frames: new Set(),
    audioFrames: new Set(),
    nextFrame: 0,
    waitingKey: false,
    lastSync: 0,
    requestedStop: false,
    rendererGone: false,
    attempt,
    awake: existing?.awake,
  };
  sessions.set(serial, entry);
  diagnose('session-start', { id: entry.id, windowId: window.id, attempt });
  // The Android runtime takes seconds to start the engine; show which part is running.
  const startProgress: Record<string, () => string> = {
    'server-pushed': () => t('Starting the engine on the phone…', 'Iniciando o motor no celular…'),
    'server-ready': () => t('Opening the device screen…', 'Abrindo a tela do aparelho…'),
  };
  session.on('diagnostic', (event: string, details: Record<string, unknown>) => {
    diagnose(event, { id: entry.id, windowId: window.id, ...details });
    const progress = event === 'start-step' && startProgress[String(details.step)];
    if (progress && session.state === 'starting') sendMirror(entry, 'session-status', progress());
  });
  if (blocker === undefined) blocker = powerSaveBlocker.start('prevent-display-sleep');
  sendMirror(entry, 'session-status', t('Connecting…', 'Conectando…'));
  session.on('log', (message: string) => log(serial + ': ' + message, 'warning'));
  session.on('state', () => broadcast());
  // A Companion that refuses (busy, indicator blocked) has said why; that is not a lost link.
  let refused = false;
  session.on('refused', () => (refused = true));
  session.on('recording', (path) => {
    broadcast();
    if (!window.isDestroyed()) sendMirror(entry, 'recording-state', Boolean(path));
  });
  session.on('info', (info) => {
    entry.waitingKey = false;
    if (!window.isDestroyed()) {
      if (!window.isMaximized() && !window.isFullScreen()) {
        const area = screen.getDisplayMatching(window.getBounds()).workArea;
        const ratio = info.width / info.height,
          previousRatio = videoRatios.get(window);
        const minimum = Math.min(MIRROR_MIN_WIDTH, Math.floor((area.height - MIRROR_BARS) * ratio));
        window.setMinimumSize(minimum, Math.round(minimum / ratio) + MIRROR_BARS);
        if (previousRatio !== ratio) {
          // A rotation keeps the long side; a same-orientation correction (the opening
          // guess vs. the encoder's rounded size) keeps the width and moves a few pixels.
          const rotated = previousRatio !== undefined && previousRatio > 1 !== ratio > 1;
          const [contentWidth, contentHeight] = window.getContentSize();
          const desired =
            previousRatio === undefined
              ? ratio > 1
                ? 960
                : 440
              : rotated
                ? contentHeight - MIRROR_BARS
                : contentWidth;
          const width = Math.floor(
            Math.min(desired, area.width - 40, (area.height - 64 - MIRROR_BARS) * ratio),
          );
          window.setContentSize(width, Math.round(width / ratio) + MIRROR_BARS);
          const bounds = window.getBounds();
          window.setPosition(
            Math.max(area.x, Math.min(bounds.x, area.x + area.width - bounds.width)),
            Math.max(area.y, Math.min(bounds.y, area.y + area.height - bounds.height)),
          );
        }
      }
      videoRatios.set(window, info.width / info.height);
      displayRatios.set(serial, info.width / info.height);
      sendMirror(entry, 'video-info', info);
    }
  });
  session.on('audio-state', (status) => {
    if (!window.isDestroyed()) sendMirror(entry, 'audio-state', status);
  });
  session.on('audio', (packet: Packet) => {
    if (window.isDestroyed() || entry.rendererGone) return;
    if (packet.flags & 2) {
      sendMirror(entry, 'audio-config', packet.data);
      return;
    }
    if (entry.audioFrames.size >= 12) return;
    const id = entry.nextFrame++;
    entry.audioFrames.add(id);
    sendMirror(entry, 'audio-frame', {
      id,
      flags: packet.flags,
      pts: packet.pts,
      data: packet.data,
    });
  });
  session.on('video', (packet: Packet) => {
    if (window.isDestroyed() || entry.rendererGone) return;
    if (packet.flags & 2) {
      sendMirror(entry, 'video-config', packet.data);
      return;
    }
    if (entry.frames.size >= 4) entry.waitingKey = true;
    if (entry.waitingKey) {
      if (!(packet.flags & 1) || entry.frames.size >= 4) {
        if (Date.now() - entry.lastSync > 1000) {
          entry.lastSync = Date.now();
          session.control({ type: 'sync' });
        }
        return;
      }
      entry.waitingKey = false;
    }
    const id = entry.nextFrame++;
    entry.frames.add(id);
    sendMirror(entry, 'video-frame', {
      id,
      flags: packet.flags,
      pts: packet.pts,
      data: packet.data,
    });
  });
  session.on('ended', (reason: string) => {
    diagnose('session-ended', {
      id: entry.id,
      windowId: window.id,
      reason,
      requestedStop: entry.requestedStop,
      rendererGone: entry.rendererGone,
    });
    broadcast();
    entry.frames.clear();
    entry.audioFrames.clear();
    // start() rejects right after ending as start-failed and startSession shows its reason;
    // the generic text here would only flash before it.
    const reportedByStart = reason === 'start-failed';
    let message = t('Mirroring could not continue.', 'Não foi possível manter o espelhamento.');
    if (!window.isDestroyed()) {
      sendMirror(entry, 'audio-state', { state: 'off' });
      const messages: Record<string, string> = {
        'phone-stop': t(
          'Mirroring was stopped on the device.',
          'Espelhamento interrompido no aparelho.',
        ),
        'companion-lost': t(
          'The connection to the Android app was interrupted.',
          'A conexão com o aplicativo Android foi interrompida.',
        ),
        'user-stop': t('Mirroring ended.', 'Espelhamento encerrado.'),
        timeout: t(
          'The device stopped responding to the connection.',
          'O aparelho deixou de responder à conexão.',
        ),
        'stream-ended': t(
          'The connection to the device was interrupted.',
          'A conexão com o aparelho foi interrompida.',
        ),
        'process-exit': t(
          'The Android engine stopped unexpectedly.',
          'O motor Android encerrou inesperadamente.',
        ),
        'protocol-error': t(
          'Communication with the device failed.',
          'Erro na comunicação com o aparelho.',
        ),
      };
      message = messages[reason] ?? message;
      if (!reportedByStart) {
        sendMirror(entry, 'session-status', message);
        if (!entry.requestedStop)
          log((device?.model ?? serial) + ': ' + (messages[reason] ?? reason), 'warning');
      }
    }
    if (
      !entry.requestedStop &&
      !quitting &&
      !window.isDestroyed() &&
      !entry.rendererGone &&
      !['phone-stop', 'user-stop', 'start-failed'].includes(reason) &&
      attempt < 3
    ) {
      void (async () => {
        await pause(1800);
        await refresh();
        if (entry.requestedStop || quitting || window.isDestroyed()) {
          await finishEntry(serial, entry);
          return;
        }
        if (devices.some((d) => d.serial === serial && d.state === 'device')) {
          log(t('Reconnecting ', 'Reconectando ') + serial + ' (' + (attempt + 1) + '/3)');
          sendMirror(entry, 'session-status', t('Reconnecting…', 'Reconectando…'));
          await start(serial, attempt + 1, entry);
        } else {
          await finishEntry(serial, entry);
          awaitDevice(serial);
          sendMirror(entry, 'session-status', { message: disconnectedMessage(), retry: true });
        }
      })();
    } else
      void finishEntry(serial, entry).then(() => {
        if (!reportedByStart)
          sendMirror(entry, 'session-status', { message, retry: !entry.requestedStop });
      });
  });
  if (fresh) {
    window.on('closed', () => {
      if (mirrorWindows.get(serial) === window) mirrorWindows.delete(serial);
    });
    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    const fit = () => {
      const ratio = videoRatios.get(window);
      if (
        !ratio ||
        window.isDestroyed() ||
        window.isMinimized() ||
        window.isMaximized() ||
        window.isFullScreen()
      )
        return;
      const bounds = window.getBounds(),
        content = window.getContentBounds();
      const next = accommodatedBounds(bounds, ratio, screen.getDisplayMatching(bounds).workArea, {
        width: bounds.width - content.width,
        height: MIRROR_BARS + bounds.height - content.height,
      });
      if (Math.abs(next.width - bounds.width) > 3 || Math.abs(next.height - bounds.height) > 3) {
        diagnose('resize-fit', { windowId: window.id, before: bounds, after: next });
        window.setBounds(next);
      }
    };
    const scheduleFit = () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(fit, RESIZE_SETTLE_MS);
    };
    window.on('resize', scheduleFit);
    window.on('unmaximize', scheduleFit);
    window.on('leave-full-screen', scheduleFit);
    window.on('maximize', () =>
      sendMirror(sessions.get(serial) ?? entry, 'window-layout', { contained: true }),
    );
    window.on('unmaximize', () =>
      sendMirror(sessions.get(serial) ?? entry, 'window-layout', { contained: false }),
    );
    window.on('minimize', () => diagnose('window-minimize', { windowId: window.id }));
    window.on('restore', () => diagnose('window-restore', { windowId: window.id }));
    window.once('closed', () => clearTimeout(resizeTimer));
    window.on('close', () => {
      const current = sessions.get(serial);
      if (current && current.window === window) {
        current.requestedStop = true;
        void current.session.stop('window-close');
      }
    });
    window.webContents.once('destroyed', () => {
      const current = sessions.get(serial);
      if (current && current.window === window) {
        current.requestedStop = true;
        current.rendererGone = true;
        void current.session.stop('renderer-destroyed').finally(() => finishEntry(serial, current));
      }
    });
    let rendererRecoveries = 0;
    window.webContents.on('render-process-gone', (_event, details) => {
      const current = sessions.get(serial);
      diagnose('renderer-gone', {
        windowId: window.id,
        reason: details.reason,
        exitCode: details.exitCode,
      });
      if (quitting || window.isDestroyed()) return;
      if (current) {
        current.rendererGone = true;
        current.frames.clear();
        current.audioFrames.clear();
        try {
          current.session.control({ type: 'touch', action: 3 });
        } catch {
          /* A disconnected session is already cleaning up. */
        }
      }
      log(
        t('The video window failed (', 'A janela de vídeo falhou (') +
          details.reason +
          t('). Restoring the picture…', '). Recuperando a imagem…'),
        'warning',
      );
      // A renderer failure must not destroy a healthy Android transport or its window.
      const resume =
        current && current.window === window && !current.requestedStop && ++rendererRecoveries <= 3;
      void (async () => {
        if (!resume && current) {
          current.requestedStop = true;
          await current.session.stop('renderer-recovery-limit');
          await finishEntry(serial, current);
          rendererRecoveries = 0;
        }
        if (window.isDestroyed()) return;
        await window.loadFile(join(__dirname, 'index.html'), {
          query: mirrorQuery(serial, device),
        });
        if (window.isDestroyed()) return;
        if (!resume || sessions.get(serial) !== current || current.requestedStop) {
          window.webContents.send('session-status', {
            message: t(
              'The video could not be restored. Try reconnecting.',
              'Não foi possível recuperar o vídeo. Tente reconectar.',
            ),
            retry: true,
          });
          return;
        }
        current.rendererGone = false;
        current.waitingKey = true;
        current.frames.clear();
        current.audioFrames.clear();
        sendMirror(current, 'window-layout', {
          contained: window.isMaximized() || window.isFullScreen(),
        });
        if (current.session.info) sendMirror(current, 'video-info', current.session.info);
        if (current.session.config) sendMirror(current, 'video-config', current.session.config);
        sendMirror(
          current,
          'session-status',
          current.session.state === 'mirroring'
            ? ''
            : {
                message: t(
                  'Reconnect to resume mirroring.',
                  'Reconecte para retomar o espelhamento.',
                ),
                retry: true,
              },
        );
        current.session.control({ type: 'sync' });
        if (current.session.audioState === 'started')
          void current.session.setAudio(false).catch(() => {});
        diagnose('renderer-recovered', { windowId: window.id, id: current.id });
      })().catch(() => {
        if (current) {
          current.requestedStop = true;
          void current.session.stop('renderer-reload-failed');
        }
      });
    });
  }
  try {
    if (!existing)
      await window.loadFile(join(__dirname, 'index.html'), { query: mirrorQuery(serial, device) });
    sendMirror(entry, 'window-layout', {
      contained: window.isMaximized() || window.isFullScreen(),
    });
    if (entry.requestedStop || window.isDestroyed()) {
      await session.stop();
      return;
    }
    if (settings.stayAwake && entry.awake === undefined) {
      entry.awake =
        unrestoredAwake.get(serial) ??
        (await adb.shell(serial, ['settings', 'get', 'global', 'stay_on_while_plugged_in']));
      unrestoredAwake.delete(serial);
      await adb.shell(serial, ['settings', 'put', 'global', 'stay_on_while_plugged_in', '3']);
    }
    await session.start();
    if (entry.requestedStop) return;
    phoneKeyboard(entry);
    if (!window.isDestroyed()) sendMirror(entry, 'session-status', '');
    awaitingDevice.delete(serial);
    diagnose('session-ready', { id: entry.id, windowId: window.id });
    log(t('Mirroring ', 'Espelhando ') + (device?.model ?? serial));
    broadcast();
  } catch (e) {
    entry.requestedStop = true;
    await session.stop();
    await finishEntry(serial, entry);
    // A start that failed because the link dropped (the device is gone, or this was already a
    // reconnect) waits for the device like a lost session, up to MAX_RESUMES times.
    await refresh();
    const gone = !devices.some((d) => d.serial === serial && d.state === 'device');
    const lost =
      !refused &&
      (gone || attempt > 0) &&
      (awaitingDevice.get(serial)?.tries ?? 0) < MAX_RESUMES &&
      !window.isDestroyed();
    if (lost) awaitDevice(serial);
    else awaitingDevice.delete(serial);
    const message = lost ? disconnectedMessage() : failureText(e);
    log((device?.model ?? serial) + ': ' + message, 'error');
    if (!window.isDestroyed()) sendMirror(entry, 'session-status', { message, retry: true });
  }
}
async function finishEntry(serial: string, entry: Entry): Promise<void> {
  if (entry.finishPromise) return entry.finishPromise;
  entry.finishPromise = (async () => {
    if (sessions.get(serial) !== entry) return;
    sessions.delete(serial);
    if (entry.awake !== undefined && !(await putAwake(serial, entry.awake)))
      unrestoredAwake.set(serial, entry.awake);
    if (!sessions.size && blocker !== undefined) {
      powerSaveBlocker.stop(blocker);
      blocker = undefined;
    }
    broadcast();
  })();
  return entry.finishPromise;
}
function mirrorQuery(serial: string, device?: Device): Record<string, string> {
  return {
    view: 'mirror',
    serial,
    name: settings.nicknames[serial] || device?.model || serial,
    lang: settings.language,
  };
}
function sendMirror(entry: Entry, channel: string, ...args: unknown[]): void {
  if (entry.rendererGone || entry.window.isDestroyed()) return;
  const contents = entry.window.webContents;
  try {
    if (!contents.isDestroyed() && !contents.isCrashed() && !contents.mainFrame.detached)
      contents.send(channel, ...args);
  } catch {
    /* A disposed render frame must never interrupt session cleanup. */
  }
}
function mediaPath(extension: string): string {
  const directory = join(
    process.env.MIRRORPANEL_TEST_MEDIA_ROOT ?? app.getPath('videos'),
    'MirrorPanel Media',
    extension === 'png' ? t('Screenshots', 'Capturas de tela') : t('Recordings', 'Gravacoes'),
  );
  mkdirSync(directory, { recursive: true });
  return join(
    directory,
    new Date().toISOString().replaceAll(':', '-').replace('.', '-') +
      '-' +
      randomBytes(3).toString('hex') +
      '.' +
      extension,
  );
}
function validateAddress(value: unknown): string {
  if (typeof value !== 'string' || !/^([\d]{1,3}\.){3}\d{1,3}:\d{1,5}$/.test(value))
    throw Error(
      t(
        'Enter IP:port, for example 192.168.1.10:5555',
        'Informe IP:porta, por exemplo 192.168.1.10:5555',
      ),
    );
  const [ip, port] = value.split(':');
  if (ip.split('.').some((n) => Number(n) > 255) || Number(port) < 1 || Number(port) > 65535)
    throw Error(t('Invalid address', 'Endereço inválido'));
  return value;
}
function handlers(): void {
  ipcMain.handle('window-action', (event, action: unknown) => {
    const window = event.sender === panel.webContents ? panel : mirrorWindow(event).window;
    if (
      typeof action !== 'string' ||
      !['state', 'minimize', 'maximize', 'close', 'always-on-top', 'panel', 'reconnect'].includes(
        action,
      )
    )
      throw Error(t('Invalid window action', 'Ação de janela inválida'));
    if (window.isDestroyed()) return null;
    if (action !== 'state') diagnose('window-action', { windowId: window.id, action });
    if (action === 'close') {
      closeOrigins.set(window, 'toolbar');
      window.close();
      return null;
    }
    if (action === 'minimize') window.minimize();
    if (action === 'maximize') {
      if (window.isMaximized()) window.unmaximize();
      else window.maximize();
    }
    if (action === 'always-on-top') window.setAlwaysOnTop(!window.isAlwaysOnTop());
    if (action === 'reconnect') {
      const { serial } = mirrorWindow(event);
      void start(assertDevice(serial));
    }
    if (action === 'panel') {
      mirrorWindow(event);
      panel.restore();
      panel.show();
      panel.focus();
    }
    return { maximized: window.isMaximized(), alwaysOnTop: window.isAlwaysOnTop() };
  });
  ipcMain.handle('snapshot', (event) => {
    assertPanel(event);
    return snapshot();
  });
  ipcMain.handle('refresh', async (event) => {
    assertPanel(event);
    await refresh();
  });
  ipcMain.handle('start', (event, serial) => {
    assertPanel(event);
    const valid = assertDevice(serial);
    void start(valid);
  });
  ipcMain.handle('stop', async (event, serial) => {
    assertPanel(event);
    const entry = sessions.get(String(serial));
    if (entry) {
      diagnose('panel-stop', { id: entry.id, windowId: entry.window.id });
      entry.requestedStop = true;
      await entry.session.stop('panel-stop');
      if (!entry.window.isDestroyed()) {
        closeOrigins.set(entry.window, 'panel-stop');
        entry.window.close();
      }
    }
  });
  ipcMain.handle('quality', (event, serial, value) => {
    assertPanel(event);
    const key = assertDevice(serial);
    if (sessions.has(key))
      throw Error(
        t('Stop mirroring to change the quality', 'Pare o espelhamento para alterar a qualidade'),
      );
    settings.quality[key] = quality(value);
    saveSettings();
    broadcast();
  });
  const renameDevice = (key: string, value: unknown) => {
    if (typeof value !== 'string' || value.length > 80)
      throw Error(t('Invalid name', 'Nome inválido'));
    settings.nicknames[key] = value.trim();
    saveSettings();
    const entry = sessions.get(key);
    if (entry && !entry.window.isDestroyed()) {
      const name = value.trim() || devices.find((d) => d.serial === key)?.model || key;
      entry.window.setTitle(name);
      sendMirror(entry, 'device-name', name);
    }
    broadcast();
  };
  ipcMain.handle('rename', (event, serial, value) => {
    assertPanel(event);
    renameDevice(assertDevice(serial), value);
  });
  // The mirror window's own settings sheet: the device is always the window's, never an argument.
  ipcMain.handle('mirror-settings', (event) => {
    const { serial } = mirrorWindow(event);
    const device = devices.find((d) => d.serial === serial);
    return {
      serial,
      name: settings.nicknames[serial] || device?.model || serial,
      quality: settings.quality[serial] ?? DEFAULT_QUALITY,
      wifi: serial.includes(':'),
    };
  });
  ipcMain.handle('mirror-settings-save', async (event, value) => {
    const key = assertDevice(mirrorWindow(event).serial);
    const update = (value ?? {}) as { name?: unknown; quality?: unknown };
    const next = quality(update.quality);
    renameDevice(key, update.name);
    const current = settings.quality[key] ?? DEFAULT_QUALITY;
    if (
      next.maxSize === current.maxSize &&
      next.fps === current.fps &&
      next.bitrate === current.bitrate
    )
      return { reconnecting: false };
    settings.quality[key] = next;
    saveSettings();
    broadcast();
    const entry = sessions.get(key);
    if (!entry) return { reconnecting: false };
    // The engine takes its quality when it starts: reconnect this window to apply it now.
    log(t('Applying the new quality on ', 'Aplicando a nova qualidade em ') + key);
    entry.requestedStop = true;
    await entry.session.stop();
    await finishEntry(key, entry);
    void start(key);
    return { reconnecting: true };
  });
  ipcMain.handle('preferences', (event, value) => {
    assertPanel(event);
    if (
      !value ||
      typeof value.alwaysOnTop !== 'boolean' ||
      typeof value.stayAwake !== 'boolean' ||
      !['pt', 'en'].includes(value.language) ||
      (value.theme !== undefined && !THEMES.includes(value.theme))
    )
      throw Error(t('Invalid preferences', 'Preferências inválidas'));
    settings.alwaysOnTop = value.alwaysOnTop;
    settings.stayAwake = value.stayAwake;
    settings.language = value.language;
    setLanguage(settings.language);
    if (value.theme) {
      settings.theme = value.theme;
      nativeTheme.themeSource = settings.theme;
    }
    if (typeof value.showSerial === 'boolean') settings.showSerial = value.showSerial;
    if (
      typeof value.hidePhoneKeyboard === 'boolean' &&
      value.hidePhoneKeyboard !== settings.hidePhoneKeyboard
    ) {
      settings.hidePhoneKeyboard = value.hidePhoneKeyboard;
      for (const entry of sessions.values()) phoneKeyboard(entry);
    }
    saveSettings();
    for (const window of mirrorWindows.values()) {
      if (window.isDestroyed()) continue;
      window.setAlwaysOnTop(settings.alwaysOnTop);
      if (!window.webContents.isCrashed()) window.webContents.send('language', settings.language);
    }
    broadcast();
  });
  ipcMain.handle('control', (event, value) => {
    const control = validateControl(value),
      session = owner(event).session;
    // A preference of the whole app, set from Preferences only.
    if (control.type === 'phone-keyboard') throw Error(t('Invalid control', 'Controle inválido'));
    return control.type === 'text'
      ? session.text(control.text, control.paste)
      : session.control(control);
  });
  ipcMain.handle('audio', (event, enabled) => {
    if (typeof enabled !== 'boolean')
      throw Error(t('Invalid audio state', 'Estado de áudio inválido'));
    return owner(event).session.setAudio(enabled);
  });
  ipcMain.on('frame-ack', (event, id: number) => {
    const entry = findBySender(sessions.values(), event.sender);
    entry?.frames.delete(id);
    entry?.audioFrames.delete(id);
  });
  ipcMain.handle('record', (event, serial) => {
    const entry = event.sender === panel.webContents ? sessions.get(String(serial)) : owner(event);
    if (!entry) throw Error(t('Start mirroring first', 'Inicie o espelhamento'));
    if (entry.session.recording) {
      const path = entry.session.recording.path;
      entry.session.stopRecording();
      log(t('Recording saved: ', 'Gravação salva: ') + path);
      return null;
    }
    const path = mediaPath('mp4');
    entry.session.startRecording(path);
    log(t('Recording: ', 'Gravando: ') + path);
    return path;
  });
  ipcMain.handle('screenshot', async (event, serial) => {
    const entry = event.sender === panel.webContents ? sessions.get(String(serial)) : owner(event);
    if (!entry || entry.window.isDestroyed())
      throw Error(t('Start mirroring first', 'Inicie o espelhamento'));
    sendMirror(entry, 'take-screenshot');
  });
  /** A screenshot from the mirror window: a PNG of reasonable size, nothing else. */
  const validPng = (png: unknown): Uint8Array => {
    if (
      !(png instanceof Uint8Array) ||
      png.byteLength < 8 ||
      png.byteLength > 32 * 1024 * 1024 ||
      Buffer.from(png).readUInt32BE(0) !== 0x89504e47
    )
      throw Error(t('Invalid PNG', 'PNG inválido'));
    return png;
  };
  ipcMain.handle('copy-png', async (event, png) => {
    owner(event);
    const bytes = new Uint8Array(validPng(png));
    // Decoding proves it is a real image before it reaches the system clipboard.
    if (nativeImage.createFromBuffer(Buffer.from(bytes)).isEmpty())
      throw Error(t('Invalid PNG', 'PNG inválido'));
    await clipboard.write([
      new ClipboardItem({ 'image/png': new Blob([bytes], { type: 'image/png' }) }),
    ]);
  });
  ipcMain.handle('save-png', (event, png) => {
    owner(event);
    validPng(png);
    const path = mediaPath('png');
    writeFileSync(path, png, { flag: 'wx' });
    log(t('Screenshot saved: ', 'Captura salva: ') + path);
    return path;
  });
  ipcMain.handle('paste', async (event) => {
    return owner(event).session.text(await clipboard.readText(), true);
  });
  ipcMain.handle('open-media', (event) => {
    assertPanel(event);
    const path = join(app.getPath('videos'), 'MirrorPanel Media');
    mkdirSync(path, { recursive: true });
    return shell.openPath(path);
  });
  ipcMain.handle('copy-logs', (event) => {
    assertPanel(event);
    clipboard.writeText(logs.map((l) => l.time + ' ' + l.message).join('\n'));
  });
  ipcMain.handle('clear-logs', (event) => {
    assertPanel(event);
    logs.length = 0;
    broadcast();
  });
  ipcMain.handle('install-update', async (event) => {
    assertPanel(event);
    if (!update || updateProgress !== null) return;
    if (sessions.size || BrowserWindow.getAllWindows().some((w) => w !== panel))
      throw Error(
        t(
          'Close the mirror windows before updating.',
          'Feche as janelas de espelho antes de atualizar.',
        ),
      );
    const target = update;
    const path = join(app.getPath('temp'), `MirrorPanel-Setup-${target.version}.exe`);
    let shown = 0;
    updateProgress = 0;
    broadcast();
    try {
      await downloadUpdate(
        target,
        path,
        (url) => net.fetch(url),
        (fraction) => {
          updateProgress = fraction;
          if (fraction - shown < 0.02 && fraction < 1) return;
          shown = fraction;
          broadcast();
        },
      );
    } catch (e) {
      updateProgress = null;
      broadcast();
      throw e;
    }
    diagnose('update-install', { version: target.version });
    // The setup asks nothing, installs per user like the first time and reopens the app.
    spawn(path, ['/SILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/CURRENTUSER'], {
      detached: true,
      stdio: 'ignore',
    }).unref();
    app.quit();
  });
  ipcMain.handle('wifi', async (event, address) => {
    assertPanel(event);
    const target = validateAddress(address);
    const result = await adb.run(['connect', target]);
    if (!result.includes('connected')) throw Error(result);
    if (!settings.wifi.includes(target)) settings.wifi.push(target);
    saveSettings();
    log(result);
    await refresh();
  });
  ipcMain.handle('pair', async (event, address, code) => {
    assertPanel(event);
    const target = validateAddress(address);
    if (typeof code !== 'string' || !/^\d{6}$/.test(code))
      throw Error(t('The code must have 6 digits', 'O código deve ter 6 dígitos'));
    const result = await adb.run(['pair', target, code]);
    if (!result.includes('Successfully paired')) throw Error(result);
    log(
      t(
        'Paired. Use the connection port to connect.',
        'Pareamento concluído. Use a porta de conexão para conectar.',
      ),
    );
    await refresh();
  });
  /** Switches a USB device to ADB over Wi-Fi on the network it is on, and connects to it. */
  const useWifi = async (valid: string) => {
    const ip = wifiAddress(await adb.shell(valid, ['ip', 'route']));
    if (!ip)
      throw Error(
        t(
          'Connect the phone to a Wi-Fi network first',
          'Conecte o celular a uma rede Wi-Fi primeiro',
        ),
      );
    await adb.device(valid, ['tcpip', '5555']);
    await pause(1200);
    const target = validateAddress(ip + ':5555');
    const result = await adb.run(['connect', target]);
    if (!result.includes('connected')) throw Error(result);
    if (!settings.wifi.includes(target)) settings.wifi.push(target);
    saveSettings();
    log(result);
    await refresh();
  };
  ipcMain.handle('usb-wifi', async (event, serial) => {
    assertPanel(event);
    await useWifi(assertDevice(serial));
  });
  ipcMain.handle('mirror-usb-wifi', (event) => useWifi(assertDevice(mirrorWindow(event).serial)));
  const installApk = async (valid: string, parent: BrowserWindow) => {
    const result = await dialog.showOpenDialog(parent, {
      title: t('Install APK on the device', 'Instalar APK no aparelho'),
      filters: [{ name: 'Android APK', extensions: ['apk'] }],
      properties: ['openFile'],
    });
    if (result.canceled) return;
    const name = await installer.install(valid, result.filePaths[0]);
    log(t('APK installed: ', 'APK instalado: ') + name);
    return name;
  };
  ipcMain.handle('install-apk', (event, serial) => {
    assertPanel(event);
    return installApk(assertDevice(serial), panel);
  });
  // The panel's adjust button on a phone that is mirroring: the settings open over its window.
  ipcMain.handle('show-mirror-settings', (event, serial) => {
    assertPanel(event);
    const window = mirrorWindows.get(assertDevice(serial));
    if (!window || window.isDestroyed())
      throw Error(t('Start mirroring first', 'Inicie o espelhamento'));
    window.restore();
    window.show();
    window.focus();
    window.webContents.send('open-device-settings');
  });
  ipcMain.handle('mirror-install-apk', (event) => {
    const { serial, window } = mirrorWindow(event);
    return installApk(assertDevice(serial), window);
  });
  ipcMain.handle('send-files', async (event, paths: unknown) => {
    const { serial, window } = mirrorWindow(event);
    assertDevice(serial);
    const files = await validateDroppedFiles(paths);
    diagnose('file-transfer-start', { windowId: window.id, count: files.length });
    try {
      const names = await fileSender.send(serial, files);
      log(t('Sent to Download: ', 'Enviado para Download: ') + names.join(', '));
      diagnose('file-transfer-complete', { windowId: window.id, count: names.length });
      return names;
    } catch (error) {
      diagnose('file-transfer-failed', { windowId: window.id });
      throw error;
    }
  });
  ipcMain.handle('install-dropped-apk', async (event, path: unknown) => {
    const { serial, window } = mirrorWindow(event);
    assertDevice(serial);
    if (typeof path !== 'string' || !path)
      throw Error(
        t('Drop an APK saved on this computer.', 'Arraste um APK salvo neste computador.'),
      );
    diagnose('apk-install-start', { windowId: window.id });
    try {
      const name = await installer.install(serial, path);
      log(t('APK installed: ', 'APK instalado: ') + name);
      diagnose('apk-install-complete', { windowId: window.id });
      return name;
    } catch (error) {
      diagnose('apk-install-failed', { windowId: window.id });
      throw error;
    }
  });
}

app.setName('MirrorPanel');
// One app per userData folder: opening the shortcut again only brings this panel forward.
// Smoke and verification profiles set their own userData first, so they run alongside.
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => {
    diagnose('second-instance', { quitting });
    // While closing there is no panel left to show; open again once cleanup finishes.
    if (quitting) reopenAfterQuit = true;
    else revealPanel(panel);
  });
  void app.whenReady().then(async () => {
    resources = app.isPackaged
      ? join(process.resourcesPath, 'resources')
      : join(app.getAppPath(), 'resources');
    diagnostics = new Diagnostics(
      join(app.getPath('userData'), 'diagnostics'),
      randomBytes(6).toString('hex'),
    );
    diagnose('app-ready', { version: app.getVersion() });
    adb = new Adb(join(resources, 'adb', 'adb.exe'));
    installer = new ApkInstaller(adb);
    fileSender = new FileSender(adb);
    loadSettings();
    handlers();
    healthTimer = setInterval(
      () =>
        diagnose('health', {
          sessions: [...sessions.values()].map((e) => ({
            id: e.id,
            windowId: e.window.id,
            attempt: e.attempt,
            rendererGone: e.rendererGone,
            queuedFrames: e.frames.size,
            ...e.session.stats(),
          })),
        }),
      10000,
    );
    // Sized for a shelf of one or two phones; the preferences view fits the same window.
    panel = secureWindow({
      width: 480,
      height: 600,
      minWidth: 380,
      minHeight: 480,
      title: 'MirrorPanel',
      show: true,
    });
    // Keep the native background in step with the theme so resizing never flashes the other one.
    nativeTheme.on('updated', () => {
      if (!panel.isDestroyed()) panel.setBackgroundColor(panelBackground());
    });
    await panel.loadFile(join(__dirname, 'index.html'));
    if (!existsSync(adb.executable) || !existsSync(join(resources, 'mirrorpanel-server.jar')))
      log(
        t(
          'Missing resources. Run npm run android before starting.',
          'Recursos ausentes. Execute npm run android antes de iniciar.',
        ),
        'error',
      );
    await refresh();
    pollTimer = setInterval(() => void refresh(), 3000);
    // The installed app looks for updates shortly after start and twice a day.
    if (app.isPackaged || updateTest) {
      // Setups downloaded by earlier updates; one still running stays until the next start.
      for (const name of readdirSync(app.getPath('temp')))
        if (/^MirrorPanel-Setup-.+\.exe$/.test(name))
          try {
            rmSync(join(app.getPath('temp'), name), { force: true });
          } catch {
            /* In use by a setup that has not exited yet. */
          }
      setTimeout(() => void checkForUpdate(), 15000);
      updateTimer = setInterval(() => void checkForUpdate(), 12 * 60 * 60 * 1000);
    }
    for (const address of settings.wifi) void adb.run(['connect', address], 6000).catch(() => {});
    panel.on('closed', () => {
      diagnose('panel-closed');
      app.quit();
    });
    if (process.env.MIRRORPANEL_SMOKE_SERIAL)
      void start(assertDevice(process.env.MIRRORPANEL_SMOKE_SERIAL));
  });
  app.on('before-quit', (event) => {
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    clearInterval(pollTimer);
    clearInterval(healthTimer);
    clearInterval(updateTimer);
    diagnose('app-before-quit');
    // Exit only after flushing recordings and cleaning owned resources. Calling
    // quit again from a cancelled before-quit could leave a windowless process.
    void Promise.allSettled(
      [...sessions.entries()].map(async ([serial, entry]) => {
        entry.requestedStop = true;
        await entry.session.stop('app-quit');
        await finishEntry(serial, entry);
      }),
    ).then(() => {
      if (reopenAfterQuit) app.relaunch();
      app.exit(Number(process.exitCode ?? 0));
    });
  });
}
