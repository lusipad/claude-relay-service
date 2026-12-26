import { defineStore } from 'pinia'
import { getSupportedClientsApi } from '@/utils/http_apis'

const FALLBACK_CLIENTS = [
  {
    id: 'claude_code',
    name: 'Claude Code CLI',
    displayName: 'Claude Code CLI',
    description: 'Anthropic Claude Code CLI & Agent SDK',
    icon: '🤖'
  },
  {
    id: 'codex_cli',
    name: 'Codex CLI / Desktop',
    displayName: 'Codex CLI / Desktop',
    description: 'OpenAI Codex CLI, Desktop & IDE extension',
    icon: '🔷'
  }
]

const ALLOWED_CLIENT_IDS = new Set(['claude_code', 'codex_cli'])

export const useClientsStore = defineStore('clients', {
  state: () => ({
    supportedClients: [],
    loading: false,
    error: null
  }),

  actions: {
    async loadSupportedClients() {
      if (this.supportedClients.length > 0) return this.supportedClients

      this.loading = true
      this.error = null
      try {
        const res = await getSupportedClientsApi()
        if (res?.success && Array.isArray(res.data)) {
          const filtered = res.data
            .filter((client) => ALLOWED_CLIENT_IDS.has(client?.id))
            .map((client) =>
              client.id === 'codex_cli'
                ? {
                    ...client,
                    name: 'Codex CLI / Desktop',
                    displayName: 'Codex CLI / Desktop',
                    description: 'OpenAI Codex CLI, Desktop & IDE extension'
                  }
                : client
            )
          this.supportedClients = filtered.length > 0 ? filtered : [...FALLBACK_CLIENTS]
        } else {
          this.error = res?.message || null
          this.supportedClients = [...FALLBACK_CLIENTS]
        }
      } catch (err) {
        this.error = err?.message || 'Failed to load supported clients'
        this.supportedClients = [...FALLBACK_CLIENTS]
      } finally {
        this.loading = false
      }
      return this.supportedClients
    }
  }
})
