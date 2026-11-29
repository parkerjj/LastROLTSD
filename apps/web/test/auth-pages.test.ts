import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthApiError, authApi } from '../src/auth/api';
import { RequestError } from '../src/request-error';
import { AuthStore, authStore, type AuthStoreApi } from '../src/auth/store';
import type { AuthSessionResponse } from '../src/auth/types';
import { isAuthPage, mountAuthPage } from '../src/auth/pages';

const mainMocks = vi.hoisted(() => ({
  initAnalytics: vi.fn(() => {
    const script = document.createElement('script');
    script.id = 'LA_COLLECT';
    document.head.append(script);
  }),
  track: vi.fn(),
  mountAuthPage: vi.fn(),
  mountAccountsPage: vi.fn(),
}));

let restoreDom: (() => void) | undefined;

function session(status: 'ACTIVE' | 'PENDING_EMAIL' = 'PENDING_EMAIL'): AuthSessionResponse {
  return {
    user: {
      id: '10000', email: 'player@example.test', display_name: '旧昵称', status,
      permission_level: status === 'ACTIVE' ? 1 : 0,
      email_verified_at: status === 'ACTIVE' ? 1 : null, created_at: 1,
      has_avatar: false, avatar_version: 0, avatar_url: '/api/v1/users/10000/avatar?v=0',
    },
    expires_at: 30_000, csrf_token: 'session-csrf',
    mail_availability: status === 'PENDING_EMAIL' ? { code: 'AVAILABLE', retry_at: null } : null,
  };
}

function installDom(path: string) {
  const dom = new JSDOM('<div id="app"></div>', { url: `http://localhost${path}` });
  const previousDocument = globalThis.document;
  const previousWindow = (globalThis as { window?: unknown }).window;
  Object.defineProperty(globalThis, 'document', { configurable: true, value: dom.window.document });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: dom.window });
  restoreDom = () => {
    Object.defineProperty(globalThis, 'document', { configurable: true, value: previousDocument });
    Object.defineProperty(globalThis, 'window', { configurable: true, value: previousWindow });
    dom.window.close();
    restoreDom = undefined;
  };
  return { dom, root: dom.window.document.querySelector<HTMLElement>('#app')! };
}

function mount(path: string, store: AuthStore = authStore) {
  const page = installDom(path);
  if (store === authStore) vi.spyOn(authStore, 'bootstrap').mockResolvedValue();
  const dispose = mountAuthPage(page.root, path, authApi, store);
  return { ...page, dispose };
}

function installAvatarCanvas(dom: JSDOM) {
  const drawImage = vi.fn();
  const context = { clearRect: vi.fn(), drawImage } as unknown as CanvasRenderingContext2D;
  Object.defineProperty(dom.window, 'createImageBitmap', {
    configurable: true,
    value: vi.fn(async () => ({ width: 256, height: 256, close: vi.fn() })),
  });
  Object.defineProperty(dom.window.HTMLCanvasElement.prototype, 'getContext', {
    configurable: true,
    value: () => context,
  });
  Object.defineProperty(dom.window.HTMLCanvasElement.prototype, 'toBlob', {
    configurable: true,
    value(callback: BlobCallback) { callback(new Blob([new Uint8Array(12)], { type: 'image/webp' })); },
  });
  return { drawImage };
}

function selectAvatarFile(dom: JSDOM, input: HTMLInputElement, name = 'new.png'): void {
  Object.defineProperty(input, 'files', {
    configurable: true,
    value: [new dom.window.File(['synthetic pixels'], name, { type: 'image/png' })],
  });
  input.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
}

afterEach(() => {
  restoreDom?.();
  authStore.clear();
  vi.restoreAllMocks();
  vi.doUnmock('../src/analytics');
  vi.doUnmock('../src/auth/pages');
  vi.doUnmock('../src/accounts-page');
  vi.resetModules();
  vi.clearAllMocks();
});

describe('auth pages', () => {
  it('matches the retained account paths and leaves removed dialog routes and the game monitor route alone', () => {
    for (const path of ['/verify-email', '/reset-password', '/account']) {
      expect(isAuthPage(path)).toBe(true);
      expect(isAuthPage(`${path}/`)).toBe(true);
    }
    for (const removed of ['/register', '/login', '/check-email', '/forgot-password', '/account/password']) {
      expect(isAuthPage(removed)).toBe(false);
    }
    expect(isAuthPage('/accounts')).toBe(false);
  });

  it('offers the compact avatar editor with save and delete actions on the account page', () => {
    authStore.setSession(session());
    const { root, dispose } = mount('/account');
    try {
      expect(root.querySelector<HTMLElement>('#account-avatar-editor .auth-avatar-editor.compact')).not.toBeNull();
      expect(root.querySelector<HTMLButtonElement>('#account-avatar-save')).not.toBeNull();
      expect(root.querySelector<HTMLButtonElement>('#account-avatar-delete')).not.toBeNull();
    } finally {
      dispose();
    }
  });

  it('shows the account tier below the email status row', () => {
    const tierOf = (value: AuthSessionResponse): string => {
      authStore.setSession(value);
      const { root, dispose } = mount('/account');
      try {
        return root.querySelector<HTMLElement>('#account-tier')?.textContent ?? '';
      } finally {
        dispose();
      }
    };
    expect(tierOf(session('PENDING_EMAIL'))).toBe('萌新用户');
    expect(tierOf(session('ACTIVE'))).toBe('正式用户');
    const sponsored = session('ACTIVE');
    sponsored.user.permission_level = 2;
    expect(tierOf(sponsored)).toBe('赞助用户');
    const administrator = session('ACTIVE');
    administrator.user.permission_level = 100;
    expect(tierOf(administrator)).toBe('管理员');
  });

  it('shows the admin backend link only for accounts with permission level 100 or above', () => {
    const linkOf = (level: number): { hidden: boolean; href: string | null } => {
      const value = session('ACTIVE');
      value.user.permission_level = level;
      authStore.setSession(value);
      const { root, dispose } = mount('/account');
      try {
        const row = root.querySelector<HTMLElement>('#account-admin-link');
        return { hidden: row?.hidden ?? true, href: row?.querySelector('a')?.getAttribute('href') ?? null };
      } finally {
        dispose();
      }
    };
    expect(linkOf(1).hidden).toBe(true);
    expect(linkOf(2).hidden).toBe(true);
    expect(linkOf(99).hidden).toBe(true);
    expect(linkOf(100)).toEqual({ hidden: false, href: '/account/admin' });
    expect(linkOf(120).hidden).toBe(false);
  });

  it('keeps the old account avatar and editable preview after an upload failure', async () => {
    authStore.setSession(session());
    const save = vi.spyOn(authApi, 'setAvatar').mockRejectedValue(new RequestError(0, 'NETWORK_ERROR', 'Failed to fetch'));
    const { dom, root, dispose } = mount('/account');
    installAvatarCanvas(dom);
    try {
      const file = root.querySelector<HTMLInputElement>('#account-avatar-editor input[type="file"]')!;
      selectAvatarFile(dom, file);
      await vi.waitFor(() => expect(root.querySelector<HTMLButtonElement>('#account-avatar-save')?.disabled).toBe(false));

      root.querySelector<HTMLButtonElement>('#account-avatar-save')!.click();
      await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(root.querySelector<HTMLElement>('#account-avatar-status')?.textContent).toContain('网络连接失败'));

      expect(save.mock.calls[0]![0].avatar_base64).toMatch(/^[A-Za-z0-9+/]+={0,2}$/u);
      expect(root.querySelector<HTMLCanvasElement>('#account-avatar-editor canvas')?.hidden).toBe(false);
      expect(file.disabled).toBe(false);
      expect(file.files?.[0]?.name).toBe('new.png');
      expect(root.querySelector<HTMLElement>('#account-avatar-placeholder')?.textContent).toBe('旧');
      expect(root.querySelector<HTMLImageElement>('#account-avatar-image')?.hidden).toBe(true);
    } finally {
      dispose();
    }
  });

  it('freezes the avatar editor through a same-user PUT and reconciliation', async () => {
    authStore.setSession(session());
    let finishSave!: (response: { user: AuthSessionResponse['user'] }) => void;
    const save = vi.spyOn(authApi, 'setAvatar').mockImplementation(() => new Promise((resolve) => {
      finishSave = resolve;
    }));
    let finishReconcile!: () => void;
    const reconcile = vi.spyOn(authStore, 'reconcile').mockImplementation(() => new Promise((resolve) => {
      finishReconcile = resolve;
    }));
    const { dom, root, dispose } = mount('/account');
    const { drawImage } = installAvatarCanvas(dom);
    const decode = vi.fn(async () => ({ width: 512, height: 256, close: vi.fn() }));
    Object.defineProperty(dom.window, 'createImageBitmap', { configurable: true, value: decode });
    try {
      const file = root.querySelector<HTMLInputElement>('#account-avatar-editor input[type="file"]')!;
      const saveButton = root.querySelector<HTMLButtonElement>('#account-avatar-save')!;
      selectAvatarFile(dom, file, 'first.png');
      await vi.waitFor(() => expect(saveButton.disabled).toBe(false));
      saveButton.click();
      await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));

      const zoom = root.querySelector<HTMLInputElement>('#account-avatar-editor [data-avatar-zoom]')!;
      const crop = root.querySelector<HTMLCanvasElement>('#account-avatar-editor [data-avatar-crop]')!;
      const cancel = root.querySelector<HTMLButtonElement>('#account-avatar-editor [data-avatar-cancel]')!;
      expect(file.disabled).toBe(true);
      expect(zoom.disabled).toBe(true);
      expect(cancel.disabled).toBe(true);
      expect(crop.tabIndex).toBe(-1);

      const drawCount = drawImage.mock.calls.length;
      const decodeCount = decode.mock.calls.length;
      selectAvatarFile(dom, file, 'second.png');
      zoom.value = '2';
      zoom.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      crop.dispatchEvent(new dom.window.MouseEvent('pointerdown', { clientX: 0, clientY: 0, bubbles: true }));
      crop.dispatchEvent(new dom.window.MouseEvent('pointermove', { clientX: 24, clientY: 12, bubbles: true }));
      const keydown = new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true });
      crop.dispatchEvent(keydown);
      cancel.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      expect(decode).toHaveBeenCalledTimes(decodeCount);
      expect(drawImage).toHaveBeenCalledTimes(drawCount);
      expect(keydown.defaultPrevented).toBe(false);
      expect(crop.hidden).toBe(false);

      const savedUser = {
        ...session().user,
        has_avatar: true,
        avatar_version: 1,
        avatar_url: '/api/v1/users/10000/avatar?v=1',
      };
      finishSave({ user: savedUser });
      await vi.waitFor(() => expect(reconcile).toHaveBeenCalledTimes(1));
      expect(root.querySelector<HTMLInputElement>('#account-avatar-editor input[type="file"]')?.disabled).toBe(true);
      finishReconcile();
      await vi.waitFor(() => expect(root.querySelector<HTMLInputElement>('#account-avatar-editor input[type="file"]')?.disabled).toBe(false));
      expect(root.querySelector<HTMLImageElement>('#account-avatar-image')?.getAttribute('src')).toBe(savedUser.avatar_url);
    } finally {
      dispose();
    }
  });

  it('cancels a local avatar draft without changing the stored account avatar', async () => {
    const current = session();
    current.user.has_avatar = true;
    current.user.avatar_version = 4;
    current.user.avatar_url = '/api/v1/users/10000/avatar?v=4';
    authStore.setSession(current);
    const save = vi.spyOn(authApi, 'setAvatar');
    const remove = vi.spyOn(authApi, 'deleteAvatar');
    const { dom, root, dispose } = mount('/account');
    installAvatarCanvas(dom);
    try {
      const file = root.querySelector<HTMLInputElement>('#account-avatar-editor input[type="file"]')!;
      selectAvatarFile(dom, file);
      await vi.waitFor(() => expect(root.querySelector<HTMLButtonElement>('#account-avatar-save')?.disabled).toBe(false));
      root.querySelector<HTMLButtonElement>('#account-avatar-editor [data-avatar-cancel]')!.click();

      expect(root.querySelector<HTMLCanvasElement>('#account-avatar-editor canvas')?.hidden).toBe(true);
      expect(root.querySelector<HTMLButtonElement>('#account-avatar-save')?.disabled).toBe(true);
      expect(root.querySelector<HTMLImageElement>('#account-avatar-image')?.getAttribute('src')).toBe(current.user.avatar_url);
      expect(root.querySelector<HTMLButtonElement>('#account-avatar-delete')?.hidden).toBe(false);
      root.querySelector<HTMLButtonElement>('#account-avatar-save')!.click();
      expect(save).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  });

  it('requires a small confirmation before deleting the stored avatar', async () => {
    const current = session();
    current.user.has_avatar = true;
    current.user.avatar_version = 4;
    current.user.avatar_url = '/api/v1/users/10000/avatar?v=4';
    authStore.setSession(current);
    const deletedUser = { ...current.user, has_avatar: false, avatar_version: 5, avatar_url: '/api/v1/users/10000/avatar?v=5' };
    const remove = vi.spyOn(authApi, 'deleteAvatar').mockResolvedValue({ user: deletedUser });
    vi.spyOn(authStore, 'reconcile').mockResolvedValue();
    const { root, dispose } = mount('/account');
    try {
      const removeButton = root.querySelector<HTMLButtonElement>('#account-avatar-delete')!;
      const confirmation = root.querySelector<HTMLElement>('#account-avatar-delete-confirmation')!;
      removeButton.click();
      expect(confirmation.hidden).toBe(false);
      root.querySelector<HTMLButtonElement>('#account-avatar-delete-cancel')!.click();
      expect(confirmation.hidden).toBe(true);
      expect(remove).not.toHaveBeenCalled();

      removeButton.click();
      root.querySelector<HTMLButtonElement>('#account-avatar-delete-confirm')!.click();
      await vi.waitFor(() => expect(remove).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(root.querySelector<HTMLElement>('#account-avatar-status')?.textContent).toBe('头像已删除。'));
      expect(confirmation.hidden).toBe(true);
      expect(root.querySelector<HTMLImageElement>('#account-avatar-image')?.hidden).toBe(true);
      expect(root.querySelector<HTMLElement>('#account-avatar-placeholder')?.hidden).toBe(false);
    } finally {
      dispose();
    }
  });

  it('clears an old avatar draft when identity changes during a save request', async () => {
    authStore.setSession(session());
    let finishSave!: (response: { user: AuthSessionResponse['user'] }) => void;
    const save = vi.spyOn(authApi, 'setAvatar').mockImplementation(() => new Promise((resolve) => {
      finishSave = resolve;
    }));
    const { dom, root, dispose } = mount('/account');
    installAvatarCanvas(dom);
    try {
      const file = root.querySelector<HTMLInputElement>('#account-avatar-editor input[type="file"]')!;
      selectAvatarFile(dom, file);
      await vi.waitFor(() => expect(root.querySelector<HTMLButtonElement>('#account-avatar-save')?.disabled).toBe(false));
      root.querySelector<HTMLButtonElement>('#account-avatar-save')!.click();
      await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));

      const next = session();
      next.user.id = '10001';
      next.user.email = 'other@example.test';
      next.user.display_name = 'B号';
      authStore.setSession(next);
      expect(root.querySelector<HTMLInputElement>('#account-avatar-editor input[type="file"]')?.files?.length ?? 0).toBe(0);
      expect(root.querySelector<HTMLCanvasElement>('#account-avatar-editor canvas')?.hidden).toBe(true);
      expect(root.querySelector<HTMLElement>('#account-display-name')?.textContent).toBe('B号');

      finishSave({ user: { ...session().user, avatar_version: 1, has_avatar: true, avatar_url: '/api/v1/users/10000/avatar?v=1' } });
      await Promise.resolve();
      await Promise.resolve();
      expect(root.querySelector<HTMLElement>('#account-avatar-placeholder')?.textContent).toBe('B');
      expect(root.querySelector<HTMLImageElement>('#account-avatar-image')?.hidden).toBe(true);
      expect(root.querySelector<HTMLElement>('#account-avatar-status')?.textContent).toBe('');
    } finally {
      dispose();
    }
  });

  it('shows the nickname row with an edit entry for pending users and hides the password change entry', () => {
    authStore.setSession(session());
    const { root, dispose } = mount('/account');
    try {
      expect(root.querySelector('#profile-form')).toBeNull();
      expect(root.querySelector<HTMLElement>('.auth-profile-name-row')).not.toBeNull();
      expect(root.querySelector<HTMLElement>('#account-display-name')?.textContent).toBe('旧昵称');
      expect(root.querySelector<HTMLButtonElement>('[data-open-name]')?.textContent).toBe('修改昵称');
      expect(root.querySelector<HTMLElement>('#account-verified')?.textContent).toBe('未验证');
      expect(root.querySelector('#account-verified .auth-email-status-note')).toBeNull();
      expect(root.querySelector('#account-mail-availability')).toBeNull();
      expect(root.querySelector('#account-status-label')).toBeNull();
      expect(root.querySelector<HTMLElement>('#account-password-link')?.hidden).toBe(true);
    } finally {
      dispose();
    }
  });

  it('shows only the verified status without a timestamp or empty notice for active sessions', () => {
    authStore.setSession(session('ACTIVE'));
    const { root, dispose } = mount('/account');
    try {
      const status = root.querySelector<HTMLElement>('#account-verified')!;
      expect(status.textContent).toBe('已验证');
      expect(status.textContent).not.toContain('2026');
      expect(status.querySelector('.auth-email-status-note')).toBeNull();
      expect(root.querySelector('#account-mail-availability')).toBeNull();
      expect(root.querySelector('#account-status-label')).toBeNull();
      expect(root.querySelector<HTMLElement>('#account-pending-message')?.hidden).toBe(true);
    } finally {
      dispose();
    }
  });

  it('appends the mail quota note after the unverified status when the daily quota is exhausted', () => {
    const pending = session('PENDING_EMAIL');
    pending.mail_availability = { code: 'MAIL_DAILY_QUOTA', retry_at: null };
    authStore.setSession(pending);
    const { root, dispose } = mount('/account');
    try {
      const status = root.querySelector<HTMLElement>('#account-verified')!;
      expect(status.querySelector('span')?.textContent).toBe('未验证');
      const note = status.querySelector<HTMLElement>('.auth-email-status-note');
      expect(note).not.toBeNull();
      expect(note?.textContent).toContain('已达到上限');
    } finally {
      dispose();
    }
  });

  it('shows a login guide for 401 account state and a manual retry for unavailable service', async () => {
    vi.spyOn(authStore, 'bootstrap').mockResolvedValue();
    vi.spyOn(authStore, 'getState').mockReturnValue({ status: 'anonymous' });
    const anonymous = mount('/account');
    try {
      expect(anonymous.root.querySelector('button[data-open-login]')).not.toBeNull();
    } finally {
      anonymous.dispose();
    }

    let serviceAvailable = false;
    const me = vi.fn(async () => {
      if (!serviceAvailable) throw new AuthApiError(503, 'AUTH_UNAVAILABLE', '账号服务暂不可用');
      return session();
    });
    const storeApi: AuthStoreApi = {
      me,
      refreshSession: vi.fn(async () => ({ expires_at: 30_000, csrf_token: 'session-csrf' })),
      logout: vi.fn(async () => undefined),
      setSessionCsrf: vi.fn(),
      clearSessionCsrf: vi.fn(),
      onSessionFailure: vi.fn(() => () => undefined),
      sessionRevision: 0,
    };
    const store = new AuthStore(storeApi, { broadcastChannel: null });
    const unavailable = mount('/account', store);
    try {
      await store.bootstrap();
      expect(store.getState()).toMatchObject({ status: 'disabled', message: '账号服务暂不可用' });
      expect(me).toHaveBeenCalledTimes(1);
      const retry = unavailable.root.querySelector<HTMLButtonElement>('[data-auth-retry]')!;
      expect(retry.hidden).toBe(false);

      serviceAvailable = true;
      retry.click();
      await vi.waitFor(() => expect(store.getState().status).toBe('pending'));
      expect(me).toHaveBeenCalledTimes(2);
      expect(unavailable.root.querySelector<HTMLElement>('#account-profile')?.hidden).toBe(false);
    } finally {
      unavailable.dispose();
    }
  });

  it('routes auth pages before analytics while keeping /accounts on its existing page', async () => {
    vi.doMock('../src/analytics', () => ({
      AnalyticsEvent: { Search: 'search', ItemHistory: 'history', MapOpen: 'map', QqGroupCopy: 'copy', AutocompleteSelect: 'select', CopyCommand: 'command' },
      initAnalytics: mainMocks.initAnalytics,
      track: mainMocks.track,
    }));
    vi.doMock('../src/auth/pages', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../src/auth/pages')>()),
      mountAuthPage: mainMocks.mountAuthPage,
    }));
    vi.doMock('../src/accounts-page', () => ({ mountAccountsPage: mainMocks.mountAccountsPage }));

    const auth = installDom('/account');
    await import('../src/main').catch(() => undefined);
    expect(mainMocks.initAnalytics).not.toHaveBeenCalled();
    expect(mainMocks.track).not.toHaveBeenCalled();
    expect(auth.dom.window.document.getElementById('LA_COLLECT')).toBeNull();
    expect(mainMocks.mountAuthPage).toHaveBeenCalledWith(auth.root, '/account', expect.anything(), expect.anything());

    vi.resetModules();
    vi.clearAllMocks();
    restoreDom?.();
    const accounts = installDom('/accounts');
    await import('../src/main');
    expect(mainMocks.initAnalytics).toHaveBeenCalledTimes(1);
    // 页面模块改为按需加载：挂载发生在动态 import 完成之后。
    await vi.waitFor(() => expect(mainMocks.mountAccountsPage).toHaveBeenCalledTimes(1));
    accounts.dom.window.close();
  });

  describe('resend verification email on /account', () => {
    it('shows the resend button for pending sessions and hides it for active sessions', () => {
      authStore.setSession(session('PENDING_EMAIL'));
      const { root: pendingRoot, dispose: disposePending } = mount('/account');
      try {
        const notice = pendingRoot.querySelector<HTMLElement>('#account-pending-message');
        expect(notice?.hidden).toBe(false);
        const btn = pendingRoot.querySelector<HTMLButtonElement>('#account-resend-email');
        expect(btn).not.toBeNull();
        expect(btn?.textContent).toBe('重新发送验证邮件');
      } finally {
        disposePending();
      }

      authStore.setSession(session('ACTIVE'));
      const { root: activeRoot, dispose: disposeActive } = mount('/account');
      try {
        const notice = activeRoot.querySelector<HTMLElement>('#account-pending-message');
        // ACTIVE 用户下整个 pending 区被隐藏
        expect(notice?.hidden).toBe(true);
      } finally {
        disposeActive();
      }
    });

    it('calls requestEmailVerification and shows success feedback with mail availability', async () => {
      authStore.setSession(session('PENDING_EMAIL'));
      vi.spyOn(authApi, 'requestEmailVerification').mockResolvedValue({
        accepted: true,
        mail_availability: { code: 'AVAILABLE', retry_at: null },
      });
      const reconcile = vi.spyOn(authStore, 'reconcile').mockResolvedValue();
      const { root, dispose } = mount('/account');
      try {
        const btn = root.querySelector<HTMLButtonElement>('#account-resend-email')!;
        const status = root.querySelector<HTMLElement>('#account-resend-status')!;
        btn.click();
        expect(btn.disabled).toBe(true);
        await vi.waitFor(() => expect(authApi.requestEmailVerification).toHaveBeenCalledTimes(1));
        expect(status.textContent).toContain('已受理');
        expect(reconcile).toHaveBeenCalledTimes(1);
        await vi.waitFor(() => expect(btn.disabled).toBe(false));
      } finally {
        dispose();
      }
    });

    it('shows an error message when the resend request fails', async () => {
      authStore.setSession(session('PENDING_EMAIL'));
      vi.spyOn(authApi, 'requestEmailVerification').mockRejectedValue(
        new AuthApiError(503, 'AUTH_UNAVAILABLE', '账号服务暂不可用'),
      );
      const { root, dispose } = mount('/account');
      try {
        const btn = root.querySelector<HTMLButtonElement>('#account-resend-email')!;
        const status = root.querySelector<HTMLElement>('#account-resend-status')!;
        btn.click();
        await vi.waitFor(() => expect(btn.disabled).toBe(false));
        expect(status.textContent).toContain('账号服务暂不可用');
      } finally {
        dispose();
      }
    });
  });

  describe('expired token guidance on /verify-email', () => {
    it('shows the goto-account link when token is null and user is already pending', () => {
      authStore.setSession(session('PENDING_EMAIL'));
      const { root, dispose } = mount('/verify-email');
      try {
        const status = root.querySelector<HTMLElement>('#verify-status')!;
        expect(status.textContent).toContain('验证链接已失效');
        expect(status.textContent).toContain('我的账号');
        const link = root.querySelector<HTMLAnchorElement>('#verify-goto-account');
        expect(link?.hidden).toBe(false);
        expect(link?.href).toContain('/account');
      } finally {
        dispose();
      }
    });

    it('shows the goto-account link when token is null and user is anonymous', () => {
      const { root, dispose } = mount('/verify-email');
      try {
        const login = root.querySelector<HTMLFormElement>('#verify-login-form')!;
        expect(login.hidden).toBe(false);
        const link = root.querySelector<HTMLAnchorElement>('#verify-goto-account');
        expect(link?.hidden).toBe(false);
        expect(link?.href).toContain('/account');
      } finally {
        dispose();
      }
    });

    it('shows goto-account link on confirm failure due to expired token', async () => {
      authStore.setSession(session('PENDING_EMAIL'));
      vi.spyOn(authApi, 'confirmEmailVerification').mockRejectedValue(
        new AuthApiError(400, 'AUTH_ACTION_INVALID', '链接已失效'),
      );

      const dom = new JSDOM('<div id="app"></div>', { url: 'http://localhost/verify-email#token=expired-token' });
      Object.defineProperty(globalThis, 'document', { configurable: true, value: dom.window.document });
      Object.defineProperty(globalThis, 'window', { configurable: true, value: dom.window });

      const root = dom.window.document.querySelector<HTMLElement>('#app')!;
      const dispose = mountAuthPage(root, '/verify-email', authApi, authStore);
      try {
        const confirmBtn = root.querySelector<HTMLButtonElement>('#verify-confirm')!;
        // wait for pending state to show confirm button
        await vi.waitFor(() => expect(confirmBtn.hidden).toBe(false));
        confirmBtn.click();
        // wait for the microtask queue to drain so catch/finally run
        await vi.waitFor(() => expect(confirmBtn.disabled).toBe(false));
        const link = root.querySelector<HTMLAnchorElement>('#verify-goto-account');
        expect(link).not.toBeNull();
        expect(link?.hidden).toBe(false);
      } finally {
        dispose();
        dom.window.close();
        restoreDom?.();
      }
    });
  });
});
