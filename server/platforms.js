export const platforms = {
  bilibili: { name: 'Bilibili', referer: 'https://www.bilibili.com/' },
  qishui: { name: '汽水音乐', referer: 'https://www.qishui.com/' },
  netease: { name: '网易云音乐', referer: 'https://music.163.com/' },
  qq: { name: 'QQ 音乐', referer: 'https://y.qq.com/' },
}

export const providerOf = item => item?.provider || 'bilibili'
export const trackPath = track => encodeURIComponent(track.bvid || track.id)
