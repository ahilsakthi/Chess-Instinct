import { beforeEach, expect, it, vi } from 'vitest';
const plugin = vi.hoisted(() => ({ beginTransfer: vi.fn(), appendTransfer: vi.fn(), readTransfer: vi.fn(), releaseTransfer: vi.fn(), saveAs: vi.fn(), share: vi.fn(), pick: vi.fn(), purgeCache: vi.fn() }));
vi.mock('../../src/platform/plugins', () => ({ BackupFile: plugin,hasNativePlugin: () => true }));
import { exportFile,pickFile } from '../../src/platform/backupShare';

beforeEach(() => {
  vi.resetAllMocks(); plugin.beginTransfer.mockResolvedValue({ id: 'transfer' }); plugin.releaseTransfer.mockResolvedValue(undefined);
  plugin.appendTransfer.mockImplementation(async ({ offset,data }) => ({ nextOffset: offset + Buffer.from(data,'base64').length }));
  plugin.saveAs.mockResolvedValue({ saved: true }); plugin.share.mockResolvedValue({ shared: true });
});
it('sends bounded base64 chunks and waits for real SAF confirmation before reporting saved', async () => {
  const bytes = Uint8Array.from({ length: 700000 }, (_,i) => i % 251);
  expect(await exportFile(bytes,'complete.gmfbackup')).toMatchObject({ ok: true });
  expect(plugin.beginTransfer).toHaveBeenCalledWith({ size: bytes.length });
  expect(plugin.appendTransfer).toHaveBeenCalledTimes(3);
  expect(plugin.appendTransfer.mock.calls.every(([arg]) => Buffer.from(arg.data,'base64').length <= 256 * 1024)).toBe(true);
  expect(Buffer.concat(plugin.appendTransfer.mock.calls.map(([arg]) => Buffer.from(arg.data,'base64')))).toEqual(Buffer.from(bytes));
  expect(plugin.saveAs).toHaveBeenCalledWith({ fileName: 'complete.gmfbackup',mimeType: 'application/octet-stream',transferId: 'transfer' });
  expect(plugin.releaseTransfer).toHaveBeenCalledWith({ id: 'transfer' });
});
it('releases incomplete native copies when append fails and never opens the save picker', async () => {
  plugin.appendTransfer.mockRejectedValue(new Error('storage full'));
  expect(await exportFile(new Uint8Array(10),'complete.gmfbackup')).toMatchObject({ ok: false });
  expect(plugin.releaseTransfer).toHaveBeenCalledOnce(); expect(plugin.saveAs).not.toHaveBeenCalled();
});
it('reads a staged picker file in chunks and releases only the owned native temporary copy', async () => {
  const bytes = new Uint8Array(400000).fill(19);
  plugin.pick.mockResolvedValue({ cancelled: false,name: 'save.gmfbackup',size: bytes.length,transferId: 'picked' });
  plugin.readTransfer.mockImplementation(async ({ offset,maxBytes }) => {
    const nextOffset = Math.min(bytes.length,offset + maxBytes);
    return { data: Buffer.from(bytes.subarray(offset,nextOffset)).toString('base64'),nextOffset,done: nextOffset === bytes.length };
  });
  expect(await pickFile()).toEqual({ name: 'save.gmfbackup',bytes });
  expect(plugin.readTransfer).toHaveBeenCalledTimes(2);
  expect(plugin.releaseTransfer).toHaveBeenCalledWith({ id: 'picked' });
});
it('rejects corrupt chunk offsets and still releases the staged copy', async () => {
  plugin.pick.mockResolvedValue({ cancelled: false,name: 'save',size: 10,transferId: 'picked' });
  plugin.readTransfer.mockResolvedValue({ data: 'AQID',nextOffset: 0,done: false });
  await expect(pickFile()).rejects.toThrow(/chunk|offset/i);
  expect(plugin.releaseTransfer).toHaveBeenCalledWith({ id: 'picked' });
});
