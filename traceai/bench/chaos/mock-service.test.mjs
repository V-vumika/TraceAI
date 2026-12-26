import { expect, it, vi } from 'vitest';
import { createMockService } from './mock-service.cjs';

const request = { messages: [{ role: 'user', content: 'ticket-42' }] };

it('shares pending replies and replays completed requests after worker replacement', async () => {
  const provider = { chat: vi.fn().mockResolvedValue({ content: 'result' }) };
  const redis = { hincrby: vi.fn().mockResolvedValue(1) };
  const chat = createMockService(provider, redis);
  const original = chat(request, 'run:node:0');
  const replacement = chat(request, 'run:node:0');
  expect(await replacement).toEqual(await original);
  expect(await chat(request, 'run:node:0')).toEqual({ content: 'result' });
  await expect(chat({ ...request, model: 'changed' }, 'run:node:0')).rejects.toThrow(/Conflicting/);
  await expect(chat(request)).rejects.toThrow(/Missing/);
  expect(provider.chat).toHaveBeenCalledTimes(1);
  expect(redis.hincrby).toHaveBeenCalledTimes(1);
  await chat(request, 'another:node:0');
  expect(provider.chat).toHaveBeenCalledTimes(2);
  expect(redis.hincrby).toHaveBeenCalledTimes(2);
});

it('counts actual retries when the provider fails before producing a response', async () => {
  const provider = {
    chat: vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue('ok'),
  };
  const redis = { hincrby: vi.fn().mockResolvedValue(1) };
  const chat = createMockService(provider, redis);
  await expect(chat(request, 'key')).rejects.toThrow('offline');
  expect(await chat(request, 'key')).toBe('ok');
  expect(redis.hincrby).toHaveBeenCalledTimes(2);
});
