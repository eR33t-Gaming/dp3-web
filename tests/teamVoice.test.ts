import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { OP_TEAM_VOICE, VOICE_BYTES, VOICE_HEADER, VOICE_SAMPLES } from '@dp3/sim';
import { createDp3Server } from '../apps/server/src/index.js';
import { decodeVoice, encodeVoice, PushToTalk, VoicePlayback } from '../apps/client/src/audio/teamVoice.js';
import { KeybindStore } from '../apps/client/src/console/keybindStore.js';
import { SettingsStore } from '../apps/client/src/core/settingsStore.js';

describe('team voice', () => {
  it('keeps the capture worklet alive through empty input and packs consecutive audio quanta', () => {
    const frames: Float32Array[] = [];
    const registerProcessor = vi.fn();
    const source = readFileSync(new URL('../apps/client/public/team-voice-capture.js', import.meta.url), 'utf8');
    runInNewContext(source, {
      registerProcessor, currentTime: 1,
      AudioWorkletProcessor: class {
        port = { postMessage: ({ samples }: { samples: Float32Array }) => frames.push(samples.slice()) };
      },
    });
    const [name, Capture] = registerProcessor.mock.calls[0];
    expect(name).toBe('team-voice-capture');
    const processor = new Capture({ processorOptions: { samples: VOICE_SAMPLES } });
    expect(processor.process([[]])).toBe(true);
    const input = Float32Array.from({ length: 640 }, (_, i) => i / 640);
    for (let i = 0; i < input.length; i += 128) {
      expect(processor.process([[input.subarray(i, i + 128)]])).toBe(true);
    }
    expect(frames).toHaveLength(2);
    expect([...frames[0], ...frames[1]]).toEqual([...input]);
    processor.port.onmessage({ data: 'stop' });
    expect(processor.process([[input]])).toBe(false);
    expect(frames).toHaveLength(2);
  });

  it('bounds queued playback per speaker and removes buffered sound on mute or leave', () => {
    const start = vi.fn();
    const disconnect = vi.fn();
    const context = {
      currentTime: 5,
      createBuffer: () => ({ getChannelData: () => new Float32Array(VOICE_SAMPLES) }),
      createBufferSource: () => ({ connect: vi.fn(), start }),
      createGain: () => ({ gain: {}, connect: vi.fn(), disconnect }),
    };
    vi.stubGlobal('window', { setTimeout, clearTimeout });
    try {
      const playback = new VoicePlayback(() => ({ context }) as unknown as GainNode, vi.fn());
      const frame = encodeVoice(new Float32Array(VOICE_SAMPLES), 1);
      for (let i = 0; i < 50; i++) playback.play('first', frame, 1);
      expect(start.mock.calls.length).toBeLessThanOrEqual(5);
      expect(start.mock.calls[0][0]).toBeCloseTo(5.04);
      playback.play('second', frame, 1);
      expect(start.mock.calls.at(-1)?.[0]).toBeCloseTo(5.04);
      playback.stop('first');
      expect([...playback.active]).toEqual(['second']);
      playback.clear();
      expect(disconnect).toHaveBeenCalledTimes(2);
      expect([...playback.active]).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps independent frames bounded and preserves silence, polarity and speech levels', () => {
    const samples = Float32Array.from({ length: VOICE_SAMPLES }, (_, i) => Math.sin(i * Math.PI / 28));
    const bytes = encodeVoice(samples, 2);
    expect(bytes.length).toBe(VOICE_BYTES);
    expect([...bytes.slice(0, VOICE_HEADER)]).toEqual([OP_TEAM_VOICE, 2, 0, 0]);
    const pcm = new Float32Array(VOICE_SAMPLES);
    decodeVoice(bytes, pcm);
    expect(pcm[0]).toBe(0);
    expect(Math.max(...pcm.map((value, i) => Math.abs(samples[i] - value)))).toBeLessThan(0.02);
  });

  it('migrates existing bindings without stealing V or restoring an intentional unbind', () => {
    let raw = JSON.stringify({ version: 1, binds: { w: '+forward', a: '+moveleft', f: 'inspect' } });
    const storage = { getItem: () => raw, setItem: (_: string, value: string) => { raw = value; } };
    const keys = new KeybindStore({ storage });
    expect(keys.getBinding('v')).toBe('+voicerecord');
    keys.unbind('v');
    expect(new KeybindStore({ storage }).getBinding('v')).toBeNull();
    raw = JSON.stringify({ version: 1, binds: { v: 'inspect' } });
    expect(new KeybindStore({ storage }).getBinding('v')).toBe('inspect');
  });

  it('preserves opt-outs and caps voice gain across settings reloads', () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    };
    const store = new SettingsStore(storage);
    expect(store.patch({ voiceMode: 'listen', voiceVolume: 2 })).toMatchObject({ voiceMode: 'listen', voiceVolume: 1 });
    store.patch({ voiceMode: 'off', voiceVolume: 0.4 });
    expect(new SettingsStore(storage).get()).toMatchObject({ voiceMode: 'off', voiceVolume: 0.4 });
  });

  it('releases a delayed mic grant after key-up and reports permission denial without transmitting', async () => {
    const stop = vi.fn();
    const send = vi.fn();
    const status = vi.fn();
    const getUserMedia = vi.fn().mockResolvedValueOnce({ getTracks: () => [{ stop }] })
      .mockRejectedValueOnce({ name: 'NotAllowedError' });
    vi.stubGlobal('window', { isSecureContext: true, AudioWorkletNode: class {}, AudioContext: class {} });
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
    try {
      const mic = new PushToTalk(send, status);
      const opening = mic.press(1);
      mic.release();
      await opening;
      expect(stop).toHaveBeenCalledOnce();
      await mic.press(1);
      expect(status).toHaveBeenLastCalledWith('idle', expect.stringContaining('blocked'));
      expect(send).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('relays only to subscribed teammates, stamps identity and rejects stale or malformed audio', async () => {
    const srv = createDp3Server({ pballDir: '__standalone__', maxPlayersPerRoom: 8 });
    try {
      srv.httpServer.listen(0, '127.0.0.1');
      await once(srv.httpServer, 'listening');
      const addr = srv.httpServer.address();
      if (!addr || typeof addr === 'string') throw Error('Missing server port');
      const url = 'ws://127.0.0.1:' + addr.port + '/ws';
      async function join(name: string, slug = 'voice', spectate = false) {
        const ws = new WebSocket(url);
        const frames: Buffer[] = [];
        ws.on('message', (raw, binary) => {
          if (binary && Buffer.isBuffer(raw) && raw[0] === OP_TEAM_VOICE) frames.push(raw);
        });
        await once(ws, 'open');
        const welcome = once(ws, 'message');
        ws.send(JSON.stringify({ type: 'join', binary: true, name, scrimSlug: slug, spectate }));
        const msg = JSON.parse(String((await welcome)[0]));
        expect(msg.teamVoiceVersion).toBe(1);
        // A pong is an ordered barrier for all earlier messages on this socket.
        const flush = async () => {
          const pong = once(ws, 'pong');
          ws.ping();
          await pong;
        };
        const listen = async (enabled: boolean) => {
          ws.send(JSON.stringify({ type: 'voice_listen', enabled }));
          await flush();
        };
        await listen(true);
        return { ws, id: msg.playerId, frames, flush, listen };
      }
      const a = await join('A');
      const enemy = await join('Other team');
      const b = await join('B');
      const observer = await join('Watching', 'voice', true);
      const other = await join('Other room', 'second');
      const room = srv.manager.getScrimRoom('voice')!;
      const frame = encodeVoice(new Float32Array(VOICE_SAMPLES), 1);
      frame[2] = 255;
      frame[3] = 255;
      a.ws.send(frame);
      a.ws.send(frame.slice(0, -1));
      a.ws.send(new Uint8Array([...frame, 1]));
      a.ws.send(encodeVoice(new Float32Array(VOICE_SAMPLES), 2));
      observer.ws.send(frame);
      await Promise.all([a.flush(), observer.flush()]);
      await Promise.all([a, b, other, enemy, observer].map(c => c.flush()));
      expect(b.frames).toHaveLength(1);
      expect(b.frames[0].readUInt16LE(2)).toBe(room.world.playerIdToSlot.get(a.id));
      expect([...a.frames, ...enemy.frames, ...observer.frames, ...other.frames]).toHaveLength(0);
      await b.listen(false);
      a.ws.send(frame);
      await a.flush();
      await b.listen(true);
      b.ws.send(JSON.stringify({ type: 'join_team', team: 2 }));
      await b.flush();
      a.ws.send(frame);
      await a.flush();
      await b.flush();
      expect(b.frames).toHaveLength(1);
      const conn = room.clients.get(a.id)!;
      const t = performance.now() + 1000;
      const send = vi.spyOn(room.clients.get(enemy.id)!, 'sendBinary');
      room.joinTeam(a.id, 2);
      for (let i = 0; i < 100; i++) room.relayVoice(conn, encodeVoice(new Float32Array(VOICE_SAMPLES), 2), t);
      expect(send.mock.calls.filter(([b]) => b[0] === OP_TEAM_VOICE)).toHaveLength(5);
      room.joinTeam(a.id, 0);
      room.relayVoice(conn, encodeVoice(new Float32Array(VOICE_SAMPLES), 2), t + 200);
      expect(send.mock.calls.filter(([b]) => b[0] === OP_TEAM_VOICE)).toHaveLength(5);
    } finally {
      await srv.close();
    }
  });
});
