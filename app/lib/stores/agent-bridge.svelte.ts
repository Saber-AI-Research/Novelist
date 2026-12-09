/**
 * Status of the agent live bridge (Settings toggle, status-bar indicator).
 * The Rust side broadcasts `agent-bridge-status` whenever an agent connects,
 * disconnects, or the author flips the setting.
 */

import { listen } from '@tauri-apps/api/event';
import { commands, type AgentBridgeStatus } from '$lib/ipc/commands';
import { platform } from '$lib/stores/platform.svelte';

const OFF: AgentBridgeStatus = { available: false, enabled: false, listening: false, clients: [], error: null };

class AgentBridgeStore {
  status = $state<AgentBridgeStatus>(OFF);
  busy = $state(false);
  private started = false;

  get connected(): boolean {
    return this.status.clients.length > 0;
  }

  /** Load the status and follow changes. Desktop builds with the bridge only. */
  async init(): Promise<() => void> {
    if (this.started || !platform.can('agent_bridge')) return () => {};
    this.started = true;
    const result = await commands.getAgentBridgeStatus();
    if (result.status === 'ok') this.status = result.data;
    try {
      const unlisten = await listen<AgentBridgeStatus>('agent-bridge-status', (event) => {
        this.status = event.payload;
      });
      return () => {
        unlisten();
        this.started = false;
      };
    } catch {
      this.started = false;
      return () => {};
    }
  }

  async setEnabled(enabled: boolean): Promise<void> {
    this.busy = true;
    try {
      const result = await commands.setAgentBridgeEnabled(enabled);
      if (result.status === 'ok') {
        this.status = result.data;
      } else {
        this.status = { ...this.status, enabled: false, listening: false, error: String(result.error) };
      }
    } finally {
      this.busy = false;
    }
  }

  async disconnect(): Promise<void> {
    const result = await commands.disconnectAgentBridgeClients();
    if (result.status === 'ok') this.status = result.data;
  }
}

export const agentBridgeStore = new AgentBridgeStore();
