import type { RosterMetaItem, TeamId } from '@dp3/sim';
import { PushToTalk, VoicePlayback, type MicState } from '../audio/teamVoice.js';
import { saveSettings, type UserSettings } from '../core/settingsStore.js';
import type { Dp3NetClient } from '../net/clientNet.js';

export class TeamVoice {
  private readonly mic: PushToTalk;
  private readonly playback: VoicePlayback;
  private readonly live = document.getElementById('team-voice-live')!;
  private readonly hint = document.getElementById('voice-hint')!;
  private readonly help = document.getElementById('voice-help')!;
  private readonly people = document.getElementById('voice-teammates')!;
  private readonly muted = new Set<string>();
  private readonly names = new Map<string, string>();
  private micState: MicState = 'idle';
  private playerId?: string;
  private team?: TeamId;
  private roster: RosterMetaItem[] = [];
  private listening = false;

  constructor(
    private readonly settings: UserSettings,
    private readonly net: Dp3NetClient,
    master: () => GainNode | undefined,
    private readonly notify: (message: string) => void,
    private readonly onTalkStart?: () => void,
  ) {
    this.playback = new VoicePlayback(master, () => this.renderLive());
    this.mic = new PushToTalk(
      bytes => net.sendBinary(bytes),
      (state, error) => {
        this.micState = state;
        this.renderLive();
        if (error) notify(error);
      },
    );
    const mode = document.getElementById('voice-mode') as HTMLSelectElement;
    const volume = document.getElementById('voice-volume') as HTMLInputElement;
    const level = document.getElementById('voice-level')!;
    mode.value = settings.voiceMode;
    volume.value = String(Math.round(settings.voiceVolume * 100));
    level.textContent = volume.value + '%';
    mode.onchange = () => {
      this.mic.reset();
      settings.voiceMode = mode.value === 'ptt' || mode.value === 'listen' ? mode.value : 'off';
      this.syncMode();
      saveSettings(settings);
    };
    volume.oninput = () => {
      settings.voiceVolume = Number(volume.value) / 100;
      level.textContent = volume.value + '%';
      if (!settings.voiceVolume) this.playback.clear();
      saveSettings(settings);
    };
    this.syncMode();
  }

  /** Every welcome starts a fresh subscription, including reconnects and rotations. */
  reset(playerId?: string): void {
    this.mic.reset();
    this.playback.clear();
    this.listening = false;
    this.team = undefined;
    if (playerId !== this.playerId) this.muted.clear();
    this.playerId = playerId;
    this.roster = [];
    this.syncMode();
  }

  setTeam(team?: TeamId): void {
    if (!this.playerId || this.team === team) return;
    this.mic.reset();
    this.playback.clear();
    this.team = team;
    this.syncMode();
  }

  setRoster(roster: RosterMetaItem[]): void {
    this.roster = roster;
    this.syncPeople();
  }

  private syncPeople(): void {
    const peers = this.listening ? this.roster.filter(p =>
      p.id !== this.playerId && !p.isBot && !p.isSpectator && p.team === this.team) : [];
    if (this.names.size === peers.length && peers.every(p => this.names.get(p.id) === p.name)) return;
    this.names.clear();
    this.people.replaceChildren();
    for (const peer of peers) {
      this.names.set(peer.id, peer.name);
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn-ghost btn-xs';
      const refresh = () => {
        const muted = this.muted.has(peer.id);
        button.textContent = (muted ? 'Unmute ' : 'Mute ') + peer.name;
        button.setAttribute('aria-pressed', String(muted));
      };
      button.onclick = () => {
        if (!this.muted.delete(peer.id)) {
          this.muted.add(peer.id);
          this.playback.stop(peer.id);
        }
        refresh();
      };
      refresh();
      this.people.appendChild(button);
    }
    for (const id of this.playback.active) {
      if (!this.names.has(id)) this.playback.stop(id);
    }
  }

  syncMode(): void {
    const mode = this.settings.voiceMode;
    const listen = Boolean(this.team) && mode !== 'off';
    if (listen !== this.listening) {
      this.listening = listen;
      this.net.send({ type: 'voice_listen', enabled: listen });
      if (!listen) this.playback.clear();
    }
    const key = this.hint.querySelector('kbd')!.textContent;
    this.hint.classList.toggle('hidden', !listen || mode !== 'ptt' || key === '—');
    this.help.textContent = mode === 'off' ? 'Team voice is off.'
      : mode === 'listen' ? 'Hear teammates with your microphone off.'
      : key === '—' ? 'Bind Team Voice in Controls to talk.'
      : 'Hold ' + key + ' to talk to teammates. Release to turn off your mic.';
    this.syncPeople();
  }

  press(): void {
    if (!this.playerId) return this.notify('Team voice is unavailable on this server');
    if (!this.team) return;
    if (this.settings.voiceMode !== 'ptt') return this.notify('Enable Push to talk in Display & Audio');
    void this.mic.press(this.team);
  }

  release(): void {
    this.mic.release();
  }

  receive(id: string, bytes: Uint8Array): void {
    if (this.listening && this.team === bytes[1] && this.names.has(id) && !this.muted.has(id)) {
      this.playback.play(id, bytes, this.settings.voiceVolume);
    }
  }

  get speaking(): boolean {
    return !this.live.classList.contains('hidden');
  }

  private renderLive(): void {
    const labels: string[] = [];
    if (this.micState === 'requesting') labels.push('Connecting mic…');
    if (this.micState === 'live') labels.push('You');
    for (const id of this.playback.active) labels.push(this.names.get(id) ?? 'Teammate');
    if (labels.length && !this.speaking) this.onTalkStart?.();
    this.live.classList.toggle('hidden', !labels.length);
    this.live.classList.toggle('transmitting', this.micState === 'live');
    this.live.textContent = labels.length ? 'TEAM  ·  ' + labels.join('  +  ') : '';
  }
}
