import { describe, expect, it, vi } from 'vitest';
import { OptionDictionaryStore } from '../src/option-state';
import { RequestError } from '../src/request-error';
import type { OptionDefinitionsResponse } from '../src/types';

const payload: OptionDefinitionsResponse = { version: 'options-v1', options: [] };

describe('option dictionary state', () => {
  it('exposes loading and empty states', async () => {
    let resolve: ((value: OptionDefinitionsResponse) => void) | undefined;
    const store = new OptionDictionaryStore({ getOptions: () => new Promise<OptionDefinitionsResponse>((done) => { resolve = done; }) });
    const pending = store.load();
    expect(store.getState().status).toBe('loading');
    resolve!(payload);
    await pending;
    expect(store.getState()).toMatchObject({ status: 'empty', definitions: [] });
  });

  it('exposes an error and retries successfully', async () => {
    const getOptions = vi.fn().mockRejectedValueOnce(new RequestError(0, 'NETWORK_ERROR', 'Failed to fetch')).mockResolvedValueOnce({ ...payload, options: [{ type: 12, handle: 'VAR_SPACCELERATION', labelZh: 'SP恢复速度增加数值%', descriptionTemplate: 'SP恢复速度增加{value}%', valueKind: 'integer', valuePolicy: 'numeric', selectable: true, unit: '', scale: 1, allowedOperators: ['gte'], paramPolicy: { mode: 'ignored', filterable: false }, repeatPolicy: 'same', displayTemplate: 'SP恢复速度增加{value}%', searchTokens: [] }] });
    const store = new OptionDictionaryStore({ getOptions });
    await store.load();
    expect(store.getState()).toMatchObject({ status: 'error', error: '词条暂时无法加载。网络连接失败，请检查网络后重试。' });
    await store.retry();
    expect(getOptions).toHaveBeenCalledTimes(2);
    expect(store.getState()).toMatchObject({ status: 'ready', definitions: [{ labelZh: 'SP恢复速度增加数值%' }] });
  });
});
