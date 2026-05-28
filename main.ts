import { App, Notice, Plugin, PluginSettingTab, Setting, requestUrl } from "obsidian"

interface XiaSyncSettings {
  apiUrl: string
  token: string
  vaultName: string
  autoSync: boolean
  syncInterval: number
}

const DEFAULT_SETTINGS: XiaSyncSettings = {
  apiUrl: "https://xiaoxiatongxue.com/api/obsidian",
  token: "",
  vaultName: "",
  autoSync: true,
  syncInterval: 60,
}

async function hashBuffer(buf: ArrayBuffer): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", buf)
  return Array.from(new Uint8Array(hash)).map(b => b.toString(16).padStart(2, "0")).join("")
}

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf)
  let binary = ""
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  return btoa(binary)
}

export default class XiaSyncPlugin extends Plugin {
  settings: XiaSyncSettings
  syncTimer: number | null = null
  statusBarEl: HTMLElement | null = null

  async onload() {
    await this.loadSettings()
    this.addStatusBar()

    this.addCommand({
      id: "xia-sync-pull",
      name: "从云端拉取更新",
      callback: () => this.syncPull(),
    })
    this.addCommand({
      id: "xia-sync-push",
      name: "推送到云端",
      callback: () => this.syncPush(),
    })

    this.addSettingTab(new XiaSyncSettingTab(this.app, this))

    if (this.settings.autoSync) {
      this.registerEvent(this.app.vault.on("modify", async (file) => {
        await this.uploadFile(file.path)
      }))
      this.registerEvent(this.app.vault.on("create", async (file) => {
        await this.uploadFile(file.path)
      }))
    }

    this.app.workspace.onLayoutReady(async () => {
      if (this.settings.autoSync && this.settings.vaultName) {
        this.setStatus("同步中...")
        await this.syncPull()
        this.setStatus("已同步")
        this.startAutoSync()
      }
    })
  }

  onunload() {
    if (this.syncTimer) clearInterval(this.syncTimer)
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData())
  }

  async saveSettings() {
    await this.saveData(this.settings)
  }

  addStatusBar() {
    this.statusBarEl = this.addStatusBarItem()
    this.statusBarEl.setText("Xia Sync: 就绪")
  }

  setStatus(text: string) {
    if (this.statusBarEl) this.statusBarEl.setText(`Xia Sync: ${text}`)
  }

  startAutoSync() {
    if (this.syncTimer) clearInterval(this.syncTimer)
    this.syncTimer = window.setInterval(() => this.syncPull(), this.settings.syncInterval * 1000)
  }

  async apiGet(path: string, params?: Record<string, string>) {
    const url = new URL(`${this.settings.apiUrl}${path}`)
    if (params) Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v))
    return await requestUrl({
      url: url.toString(),
      method: "GET",
      headers: { Authorization: `Bearer ${this.settings.token}` },
    })
  }

  async syncPull() {
    if (!this.settings.vaultName) {
      new Notice("请先在设置中配置 Vault 名称")
      return
    }

    try {
      const localHashes = await this.getLocalFileHashes()
      const res = await requestUrl({
        url: `${this.settings.apiUrl}/vaults/${encodeURIComponent(this.settings.vaultName)}/sync`,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.settings.token}`,
        },
        body: JSON.stringify({ files: localHashes }),
      })

      const data = res.json
      if (!data.success) {
        new Notice(`同步失败: ${data.error || "未知错误"}`)
        return
      }

      let pulled = 0
      for (const item of data.needsDownload || []) {
        try {
          const fileRes = await this.apiGet(
            `/vaults/${encodeURIComponent(this.settings.vaultName)}/file`,
            { path: item.path }
          )

          const dir = item.path.includes("/") ? item.path.substring(0, item.path.lastIndexOf("/")) : ""
          if (dir) {
            try { await this.app.vault.createFolder(dir) } catch {}
          }

          await this.app.vault.adapter.writeBinary(item.path, fileRes.arrayBuffer)
          pulled++
        } catch {}
      }

      let pushed = 0
      for (const path of data.needsUpload || []) {
        try {
          await this.uploadFile(path)
          pushed++
        } catch {}
      }

      if (pulled > 0 || pushed > 0) {
        new Notice(`同步完成: 拉取 ${pulled} 个, 推送 ${pushed} 个`)
      }
      this.setStatus("已同步")
    } catch (e: any) {
      this.setStatus("同步失败")
      new Notice(`同步失败: ${e.message}`)
    }
  }

  async syncPush() {
    const files = this.app.vault.getFiles()
    let count = 0
    for (const file of files) {
      try {
        await this.uploadFile(file.path)
        count++
      } catch {}
    }
    new Notice(`推送完成: ${count} 个文件`)
  }

  async uploadFile(filePath: string) {
    const content = await this.app.vault.adapter.readBinary(filePath)
    const hash = await hashBuffer(content)
    const contentB64 = arrayBufferToBase64(content)

    await requestUrl({
      url: `${this.settings.apiUrl}/vaults/${encodeURIComponent(this.settings.vaultName)}/file?path=${encodeURIComponent(filePath)}`,
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.settings.token}`,
      },
      body: JSON.stringify({ content: contentB64, hash }),
    })
  }

  async getLocalFileHashes(): Promise<Array<{ path: string; hash: string; modifiedAt: string }>> {
    const files = this.app.vault.getFiles()
    const result: Array<{ path: string; hash: string; modifiedAt: string }> = []
    for (const file of files) {
      const content = await this.app.vault.readBinary(file)
      const hash = await hashBuffer(content)
      result.push({ path: file.path, hash, modifiedAt: new Date(file.stat.mtime).toISOString() })
    }
    return result
  }
}

class XiaSyncSettingTab extends PluginSettingTab {
  plugin: XiaSyncPlugin

  constructor(app: App, plugin: XiaSyncPlugin) {
    super(app, plugin)
    this.plugin = plugin
  }

  display(): void {
    const { containerEl } = this
    containerEl.empty()
    containerEl.createEl("h2", { text: "Xia Sync - 设置" })

    new Setting(containerEl)
      .setName("API 地址").setDesc("xia-next Obsidian API")
      .addText(t => t.setPlaceholder("https://xiaoxiatongxue.com/api/obsidian").setValue(this.plugin.settings.apiUrl)
        .onChange(async v => { this.plugin.settings.apiUrl = v; await this.plugin.saveSettings() }))

    new Setting(containerEl)
      .setName("Token").setDesc("AIHUB 访问令牌")
      .addText(t => t.setPlaceholder("sk-...").setValue(this.plugin.settings.token)
        .onChange(async v => { this.plugin.settings.token = v; await this.plugin.saveSettings() }))

    new Setting(containerEl)
      .setName("Vault 名称").setDesc("云端文件夹名")
      .addText(t => t.setPlaceholder("knowledge").setValue(this.plugin.settings.vaultName)
        .onChange(async v => { this.plugin.settings.vaultName = v; await this.plugin.saveSettings() }))

    new Setting(containerEl)
      .setName("自动同步").setDesc("启动拉取 + 保存推送")
      .addToggle(t => t.setValue(this.plugin.settings.autoSync)
        .onChange(async v => { this.plugin.settings.autoSync = v; await this.plugin.saveSettings() }))

    new Setting(containerEl)
      .setName("同步间隔（秒）").setDesc("自动拉取间隔")
      .addSlider(s => s.setLimits(30, 300, 30).setValue(this.plugin.settings.syncInterval).setDynamicTooltip()
        .onChange(async v => { this.plugin.settings.syncInterval = v; await this.plugin.saveSettings() }))
  }
}
