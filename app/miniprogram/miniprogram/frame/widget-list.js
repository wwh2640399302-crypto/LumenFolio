const { durationLabel } = require("./duration")
const location = require("./location")

const types = [
  { kind: "weather", name: "天气", hint: "实时天气与预报", tone: "tone-blue", icon: "icon-weather" },
  { kind: "calendar", name: "日历", hint: "每月自动翻页", tone: "tone-mint", icon: "icon-calendar" },
  { kind: "memo", name: "备忘录", hint: "记录日常与计划", tone: "tone-yellow", icon: "icon-note" },
  { kind: "countdown", name: "纪念日", hint: "记录过去，倒数未来", tone: "tone-coral", icon: "icon-countdown" },
]

function weatherItem(playlist) {
  const type = types.find((item) => item.kind === "weather")
  const weather = playlist && playlist.weather
  const place = weather ? location.placeLabel(weather) : ""
  const title = place || (weather && weather.location_configured ? "已定位" : "未设置地点")
  return {
    kind: "weather",
    id: "weather.bin",
    title,
    label: type.name,
    hint: type.hint,
    icon: type.icon,
    rule: weather ? {
      id: "weather.bin",
      enabled: Boolean(weather.enabled),
      minutes: weather.minutes,
      label: durationLabel(weather.minutes),
    } : null,
  }
}

/** 新固件直接列出组件，旧版从图库逐页读取。过期请求不再提交结果。 */
async function readWidgetList(session, current, previous = []) {
  let items = []
  let widgets = null
  if (typeof session.widgets === "function") {
    try {
      widgets = await session.widgets()
    } catch (error) {
      if (error.status !== 404) throw error
    }
  }
  if (widgets?.available === false) throw new Error("请插入存储卡后重新读取组件")
  if (widgets) {
    let weatherState = null
    let calendarAdded = false
    const states = []
    for (const state of widgets.widgets) {
      const { id, kind, has_user_content: hasUserContent } = state
      const missing = Boolean(state.registered && !state.exists)
      if (kind === "weather") {
        if (hasUserContent || missing) weatherState = state
        continue
      }
      const template = /^(?:LF-calendar|LF-memo|LF-countdown)\.bin$/i.test(id)
      if (!hasUserContent && !missing && (template || !state.registered)) continue
      if (kind === "calendar") {
        if (calendarAdded) continue
        calendarAdded = true
      }
      states.push(state)
    }
    if (!current()) return
    const playlistPromise = weatherState
      ? session.playlist().catch(() => null)
      : Promise.resolve(null)
    // 目录携带单文件修订号。轮播顺序或规则变化时，只重新读取变更的正文。
    const byId = new Map(previous.map(item => [item.id, item]))
    const loaded = await Promise.all(states.map(async (state) => {
      const { id, kind } = state
      const template = /^(?:LF-calendar|LF-memo|LF-countdown)\.bin$/i.test(id)
      const cached = byId.get(id)
      let model
      if (!state.exists) {
        const type = types.find((t) => t.kind === kind)
        model = type ? { kind, title: type.name, body: "", target: 0 } : null
      } else if (state.revision && cached?.kind === kind && cached.revision === state.revision) {
        model = cached
      } else {
        model = await session.widget(id).catch((error) => {
          if (error.status !== 404) throw error
        })
      }
      if (!model) return null
      const type = types.find((t) => t.kind === model.kind)
      const minutes = Number(state.minutes) || 0
      const rule = state.registered
        ? { id, enabled: Boolean(state.enabled), minutes, label: durationLabel(minutes) }
        : null
      if (!type) return null
      return {
        ...model, id, label: type.name, icon: type.icon, rule, revision: state.revision,
        registered: Boolean(state.registered), carousel: Boolean(state.carousel),
        template,
      }
    }))
    if (!current()) return
    items = loaded.filter(Boolean)
    if (weatherState) {
      const playlist = await playlistPromise
      if (!current()) return
      items.unshift(weatherItem(playlist))
    }
  } else {
    let weatherPicture = null
    let calendarAdded = false
    let after = ""
    do {
      const page = await session.pictures("sd", after)
      for (const picture of page.pictures) {
        const { id } = picture
        if (String(id).toLowerCase() === "weather.bin") {
          weatherPicture = picture
          continue
        }
        if (!/^(?:LF-calendar|LF-(?:countdown|memo)(?:-\d{13})?)\.bin$/i.test(id)) continue
        if (!current()) return
        const model = await session.widget(id).catch((error) => {
          if (error.status !== 404) throw error
        })
        if (!model) continue
        const type = types.find((t) => t.kind === model.kind)
        const rule = typeof picture.enabled === "boolean"
          ? { id, enabled: picture.enabled, minutes: picture.minutes, label: durationLabel(picture.minutes) }
          : null
        const template = /^(?:LF-calendar|LF-memo|LF-countdown)\.bin$/i.test(id)
        if (model.kind === "calendar") {
          if (calendarAdded) continue
          calendarAdded = true
        }
        if (type) items.push({ ...model, id, label: type.name, icon: type.icon, rule, template, revision: picture.revision })
      }
      after = page.next
    } while (after && current())
    if (weatherPicture) {
      const playlist = await session.playlist().catch(() => null)
      if (!current()) return
      items.unshift(weatherItem(playlist))
    }
  }
  return items
}

module.exports = { types, readWidgetList }
