import { App, Modal, Notice, Plugin, PluginSettingTab, Setting, requestUrl } from "obsidian"
import * as crypto from "crypto"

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

export default class XiaSyncPlugin extends Plugin {
  settings: XiaSyncSettings
  syncTimer: number | null = null
  statusBarEl: HTMLElement | null = null

  async onload() {
    await this.loadSettings()
    this.addStatusBar()

    // 命令：手动同步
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

    // 设置页面
    this.addSettingTab(new XiaSyncSettingTab(this.app, this))

    // 文件保存时自动推送
    if (this.settings.autoSync) {
      this.registerEvent(
        this.app.vault.on("modify", async (file) => {
          await this.uploadFile(file.path)
        })
      )
      this.registerEvent(
        this.app.vault.on("create", async (file) => {
          await this.uploadFile(file.path)
        })
      )
    }

    // 启动时自动拉取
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
    this.statusBarEl.setText("小夏 Sync: 就绪")
  }

  setStatus(text: string) {
    if (this.statusBarEl) this.statusBarEl.setText(`小夏 Sync: ${text}`)
  }

  startAutoSync() {
    if (this.syncTimer) clearInterval(this.syncTimer)
    this.syncTimer = window.setInterval(() => {
      this.syncPull()
    }, this.settings.syncInterval * 1000)
  }

  // ─── API helpers ─────────────────────────────

  async apiGet(path: string, params?: Record<string, string>) {
    const url = new URL(`${this.settings.apiUrl}${path}`)
    if (params) Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v))
    return await requestUrl({
      url: url.toString(),
      method: "GET",
      headers: { Authorization: `Bearer ${this.settings.token}` },
    })
  }

  async apiPut(path: string, body: any) {
    return await requestUrl({
      url: `${this.settings.apiUrl}${path}`,
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.settings.token}`,
      },
      body: JSON.stringify(body),
    })
  }

  // ─── Sync ────────────────────────────────────

  async syncPull() {
    if (!this.settings.vaultName) {
      new Notice("请先在设置中配置 Vault 名称")
      return
    }

    try {
      // 1. 对比 hash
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

      // 2. 下载新增/修改的文件
      let pulled = 0
      for (const item of data.needsDownload || []) {
        try {
          const fileRes = await this.apiGet(
            `/vaults/${encodeURIComponent(this.settings.vaultName)}/file`,
            { path: item.path }
          )

          const filePath = `${this.settings.vaultName}/${item.path}`
          const dir = filePath.substring(0, filePath.lastIndexOf("/"))
          if (dir && dir !== this.settings.vaultName) {
            try { await this.app.vault.createFolder(dir) } catch {}
          }

          const adapter = this.app.vault.adapter
          await adapter.writeBinary(filePath, fileRes.arrayBuffer)
          pulled++
        } catch {}
      }

      // 3. 上传本地独有的文件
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
    new Notice("小夏 Sync: 开始推送...")
    // 全量上传所有文件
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
    const adapter = this.app.vault.adapter
    const content = await adapter.readBinary(filePath)
    const hash = crypto.createHash("md5").update(Buffer.from(content)).digest("hex")

    // 通过网盘上传 API
    const formData = new FormData()
    formData.append("files", new Blob([content]), filePath)
    formData.append("parentPath", `/obsidian/${this.settings.vaultName}`)

    await requestUrl({
      url: `${this.settings.apiUrl.replace("/obsidian", "/smart-drive")}/files`,
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.settings.token}`,
      },
      body: formData,
    })
  }

  async getLocalFileHashes(): Promise<Array<{ path: string; hash: string; modifiedAt: string }>> {
    const files = this.app.vault.getFiles()
    const result: Array<{ path: string; hash: string; modifiedAt: string }> = []
    for (const file of files) {
      const content = await this.app.vault.readBinary(file)
      const hash = crypto.createHash("md5").update(Buffer.from(content)).digest("hex")
      result.push({
        path: file.path,
        hash,
        modifiedAt: new Date(file.stat.mtime).toISOString(),
      })
    }
    return result
  }
}

// ─── Settings Tab ──────────────────────────────────

class XiaSyncSettingTab extends PluginSettingTab {
  plugin: XiaSyncPlugin

  constructor(app: App, plugin: XiaSyncPlugin) {
    super(app, plugin)
    this.plugin = plugin
  }

  display(): void {
    const { containerEl } = this
    containerEl.empty()

    containerEl.createEl("h2", { text: "小夏同学 Sync — 设置" })

    new Setting(containerEl)
      .setName("API 地址")
      .setDesc("xia-next 的 Obsidian API 地址")
      .addText(text => text
        .setPlaceholder("https://xiaoxiatongxue.com/api/obsidian")
        .setValue(this.plugin.settings.apiUrl)
        .onChange(async (value) => {
          this.plugin.settings.apiUrl = value
          await this.plugin.saveSettings()
        }))

    new Setting(containerEl)
      .setName("Token")
      .setDesc("AIHUB 访问令牌 (Bearer Token)")
      .addText(text => text
        .setPlaceholder("sk-...")
        .setValue(this.plugin.settings.token)
        .onChange(async (value) => {
          this.plugin.settings.token = value
          await this.plugin.saveSettings()
        }))

    new Setting(containerEl)
      .setName("Vault 名称")
      .setDesc("云端 Vault 文件夹名，例如 knowledge")
      .addText(text => text
        .setPlaceholder("knowledge")
        .setValue(this.plugin.settings.vaultName)
        .onChange(async (value) => {
          this.plugin.settings.vaultName = value
          await this.plugin.saveSettings()
        }))

    new Setting(containerEl)
      .setName("自动同步")
      .setDesc("启动时自动拉取，保存时自动推送")
      .addToggle(toggle => toggle
        .setValue(this.plugin.settings.autoSync)
        .onChange(async (value) => {
          this.plugin.settings.autoSync = value
          await this.plugin.saveSettings()
        }))

    new Setting(containerEl)
      .setName("同步间隔（秒）")
      .setDesc("自动拉取的时间间隔")
      .addSlider(slider => slider
        .setLimits(30, 300, 30)
        .setValue(this.plugin.settings.syncInterval)
        .setDynamicTooltip()
        .onChange(async (value) => {
          this.plugin.settings.syncInterval = value
          await this.plugin.saveSettings()
        }))
  }
}
