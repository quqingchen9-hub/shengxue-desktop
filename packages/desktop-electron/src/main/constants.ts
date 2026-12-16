import { app } from "electron"
import { SHENGXUE_UPDATE_CHANNEL, parseShengxueChannel } from "./app-identity"

export const CHANNEL = parseShengxueChannel(import.meta.env.OPENCODE_CHANNEL)

// 发布源已就绪（985hub 后台自建源，latest-v2 通道），
// 仅打包后的 prod 通道启用；dev 通道与 dev 运行不提供自动更新
export const UPDATER_ACTIVE = app.isPackaged && CHANNEL === "prod"

// V2 uses its own updater pointer so v1 users are never upgraded across the
// migration boundary automatically.
export const UPDATE_CHANNEL = SHENGXUE_UPDATE_CHANNEL
export const UPDATE_FEED_BASE = "https://cdn.985hub.cn/updates"
