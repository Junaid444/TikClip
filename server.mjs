
import express from 'express'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import dns from 'node:dns/promises'
import net from 'node:net'
import { igdl, fbdown, twitter, ttdl } from 'btch-downloader'

const app = express()
const port = process.env.PORT || 3001
const root = path.dirname(fileURLToPath(import.meta.url))

app.use(express.json({ limit: '10kb' }))

// Supported social-media hosts
const supportedHosts = new Set([
  'tiktok.com',
  'www.tiktok.com',
  'm.tiktok.com',
  'vm.tiktok.com',
  'vt.tiktok.com',
  'instagram.com',
  'www.instagram.com',
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'youtu.be',
  'facebook.com',
  'www.facebook.com',
  'm.facebook.com',
  'fb.watch',
  'x.com',
  'www.x.com',
  'twitter.com',
  'www.twitter.com'
])

function isSupportedUrl(value) {
  try {
    const parsed = new URL(value)
    return (
      parsed.protocol === 'https:' &&
      !parsed.username &&
      !parsed.password &&
      supportedHosts.has(parsed.hostname.toLowerCase())
    )
  } catch {
    return false
  }
}

function isInstagramUrl(value) {
  try {
    const host = new URL(value).hostname.toLowerCase()
    return host === 'instagram.com' || host === 'www.instagram.com'
  } catch {
    return false
  }
}

function isFacebookUrl(value) {
  try {
    const host = new URL(value).hostname.toLowerCase()
    return [
      'facebook.com',
      'www.facebook.com',
      'm.facebook.com',
      'fb.watch'
    ].includes(host)
  } catch {
    return false
  }
}

function isTwitterUrl(value) {
  try {
    const host = new URL(value).hostname.toLowerCase()
    return [
      'x.com',
      'www.x.com',
      'twitter.com',
      'www.twitter.com'
    ].includes(host)
  } catch {
    return false
  }
}

function extractInstagramShortcode(value) {
  try {
    const parsed = new URL(value)
    const match = parsed.pathname.match(/\/(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/)
    return match ? match[1] : null
  } catch {
    return null
  }
}

function normalizeTikWmUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return ''
  return rawUrl.startsWith('/') ? `https://www.tikwm.com${rawUrl}` : rawUrl
}

// Avoid proxying requests to local/private network addresses.
function isPrivateIPv4(ip) {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some(n => n < 0 || n > 255)) {
    return true
  }

  const [a, b] = parts

  return (
    a === 0 || a === 10 || a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 0 || b === 168)) ||
    (a === 198 && (b === 18 || b === 19))
  )
}

function isPrivateIPv6(ip) {
  const address = ip.toLowerCase()
  return (
    address === '::' ||
    address === '::1' ||
    address.startsWith('fc') ||
    address.startsWith('fd') ||
    /^fe[89ab]/.test(address) ||
    address.startsWith('::ffff:')
  )
}

async function isPublicHttpsUrl(value) {
  try {
    const url = new URL(value)

    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      !url.hostname
    ) {
      return false
    }

    const host = url.hostname.toLowerCase()

    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local')
    ) {
      return false
    }

    const ipVersion = net.isIP(host)

    if (ipVersion === 4) return !isPrivateIPv4(host)
    if (ipVersion === 6) return !isPrivateIPv6(host)

    const records = await dns.lookup(host, { all: true })

    return records.length > 0 && records.every(record => {
      if (record.family === 4) return !isPrivateIPv4(record.address)
      if (record.family === 6) return !isPrivateIPv6(record.address)
      return false
    })
  } catch {
    return false
  }
}

function isTikTokUrl(value) {
  try {
    const host = new URL(value).hostname.toLowerCase()
    return [
      'tiktok.com',
      'www.tiktok.com',
      'm.tiktok.com',
      'vm.tiktok.com',
      'vt.tiktok.com'
    ].includes(host)
  } catch {
    return false
  }
}

// TikTok resolver (handles videos, audio, and photo slides, with 1s rate-limit retry)
async function resolveTikTok(url, quality, mode) {
  const endpoint = new URL('https://www.tikwm.com/api/')
  endpoint.searchParams.set('url', url)
  endpoint.searchParams.set('hd', '1')

  let result
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch(endpoint, {
      headers: { 'User-Agent': 'TikClip/1.0' },
      signal: AbortSignal.timeout(20000)
    })

    if (!res.ok) {
      throw new Error(`TikTok resolver returned HTTP ${res.status}`)
    }

    result = await res.json()
    if (result?.code === 0 && result?.data) break

    // TikWM free tier enforces 1 req/s; retry once after 1.1s if rate-limited.
    if (attempt === 0 && result?.code === -1) {
      await new Promise(resolve => setTimeout(resolve, 1100))
      continue
    }

    throw new Error(result?.msg || 'TikTok could not provide this media.')
  }

  const data = result?.data
  if (!data || result.code !== 0) {
    throw new Error('TikTok could not provide this media.')
  }

  if (mode !== 'audio' && Array.isArray(data.images) && data.images.length > 0) {
    const safeImages = []
    for (const img of data.images) {
      const normalized = normalizeTikWmUrl(img)
      if (normalized && await isPublicHttpsUrl(normalized)) {
        safeImages.push(normalized)
      }
    }
    if (safeImages.length > 0) {
      return { images: safeImages }
    }
  }

  const rawMediaUrl = mode === 'audio'
    ? data.music
    : quality === 'standard'
      ? data.play
      : data.hdplay || data.play

  const mediaUrl = normalizeTikWmUrl(rawMediaUrl)

  if (!mediaUrl || !await isPublicHttpsUrl(mediaUrl)) {
    throw new Error('TikTok did not return a valid media URL.')
  }

  return {
    url: mediaUrl,
    filename: `tikclip-${mode}.${mode === 'audio' ? 'mp3' : 'mp4'}`
  }
}

// Instagram resolver via btch-downloader (retries once on transient empty response)
async function resolveInstagram(url, mode) {
  if (mode === 'audio') {
    throw new Error('Instagram audio-only extraction is not supported without Cobalt.')
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    const data = await igdl(url)
    const items = Array.isArray(data?.result) ? data.result : []

    for (const item of items) {
      const candidate = item?.url
      if (typeof candidate === 'string' && candidate && await isPublicHttpsUrl(candidate)) {
        const shortcode = extractInstagramShortcode(url) || 'media'
        return {
          url: candidate,
          filename: `tikclip-instagram-${shortcode}.mp4`
        }
      }
    }

    if (attempt === 0) {
      await new Promise(resolve => setTimeout(resolve, 800))
    }
  }

  throw new Error('Instagram could not provide a downloadable video for this link.')
}

// Facebook resolver via btch-downloader (retries once on transient empty response)
async function resolveFacebook(url, quality, mode) {
  if (mode === 'audio') {
    throw new Error('Facebook audio-only extraction is not supported without Cobalt.')
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    const data = await fbdown(url)
    const candidate =
      quality === 'standard'
        ? data?.Normal_video || data?.HD
        : data?.HD || data?.Normal_video

    if (typeof candidate === 'string' && candidate && await isPublicHttpsUrl(candidate)) {
      return {
        url: candidate,
        filename: 'tikclip-facebook.mp4'
      }
    }

    if (attempt === 0) {
      await new Promise(resolve => setTimeout(resolve, 800))
    }
  }

  throw new Error('Facebook could not provide a downloadable video for this link.')
}

// X / Twitter resolver via btch-downloader
async function resolveTwitter(url, quality, mode) {
  if (mode === 'audio') {
    throw new Error('X audio-only extraction is not supported without Cobalt.')
  }

  const data = await twitter(url)
  const entries = Array.isArray(data?.url) ? data.url : []
  let candidate = ''

  for (const entry of entries) {
    if (quality === 'standard') {
      candidate = entry?.sd || entry?.hd || candidate
    } else {
      candidate = entry?.hd || entry?.sd || candidate
    }
    if (candidate) break
  }

  if (typeof candidate === 'string' && await isPublicHttpsUrl(candidate)) {
    return {
      url: candidate,
      filename: 'tikclip-x.mp4'
    }
  }

  throw new Error('X could not provide a downloadable video for this link.')
}

// Cobalt resolver
async function resolveCobalt(url, quality, mode) {
  // Configure COBALT_API_URL to an instance you own
  // or an instance whose owner has authorized your application.
  const base = process.env.COBALT_API_URL

  if (!base) {
    throw new Error(
      'Cobalt is not configured. Set COBALT_API_URL to an authorized Cobalt instance.'
    )
  }

  const endpoint = new URL(base)

  if (endpoint.protocol !== 'https:') {
    throw new Error('COBALT_API_URL must use HTTPS.')
  }

  // Current Cobalt API documentation uses POST /.
  endpoint.pathname = '/'
  endpoint.search = ''
  endpoint.hash = ''

  const headers = {
    Accept: 'application/json',
    'Content-Type': 'application/json'
  }

  if (process.env.COBALT_API_KEY) {
    headers.Authorization = `Api-Key ${process.env.COBALT_API_KEY}`
  }

  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      url,
      videoQuality:
        quality === 'max' ? 'max' :
        quality === 'standard' ? '480' : '720',
      downloadMode: mode === 'audio' ? 'audio' : 'auto',
      audioFormat: 'mp3'
    }),
    signal: AbortSignal.timeout(30000)
  })

  const data = await res.json().catch(() => ({}))

  if (!res.ok || data.status === 'error') {
    throw new Error(
      data?.error?.code ||
      data?.error?.message ||
      data?.text ||
      `Cobalt returned HTTP ${res.status}`
    )
  }

  let mediaUrl = ''

  if (['tunnel', 'redirect'].includes(data.status)) {
    mediaUrl = data.url
  } else if (data.status === 'picker' && data.picker?.length) {
    mediaUrl = data.picker[0].url
  }

  if (!mediaUrl || !await isPublicHttpsUrl(mediaUrl)) {
    throw new Error(
      'No valid downloadable URL was returned. This service may require additional processing.'
    )
  }

  return {
    url: mediaUrl,
    filename: data.filename ||
      `tikclip-${mode}.${mode === 'audio' ? 'mp3' : 'mp4'}`
  }
}

// Photo slides resolution (TikTok photo posts)
app.get('/api/slides', async (request, response) => {
  const url = typeof request.query.url === 'string'
    ? request.query.url.trim()
    : ''

  if (!url || !isSupportedUrl(url)) {
    return response.status(400).json({
      error: 'Please enter a valid HTTPS link from a supported platform.'
    })
  }

  if (!isTikTokUrl(url)) {
    return response.status(404).json({
      error: 'No photo slides found in this link.'
    })
  }

  try {
    const endpoint = new URL('https://www.tikwm.com/api/')
    endpoint.searchParams.set('url', url)
    endpoint.searchParams.set('hd', '1')

    const res = await fetch(endpoint, {
      headers: { 'User-Agent': 'TikClip/1.0' },
      signal: AbortSignal.timeout(15000)
    })

    if (!res.ok) {
      return response.status(404).json({
        error: 'No photo slides found in this link.'
      })
    }

    const result = await res.json()
    const rawImages = Array.isArray(result?.data?.images)
      ? result.data.images
      : []

    const safeImages = []
    for (const img of rawImages) {
      if (typeof img === 'string' && await isPublicHttpsUrl(img)) {
        safeImages.push(img)
      }
    }

    if (safeImages.length === 0) {
      return response.status(404).json({
        error: 'No photo slides found in this link.'
      })
    }

    return response.json({ images: safeImages })
  } catch (error) {
    console.warn('Slides resolution failed:', error.message)
    return response.status(502).json({
      error: 'Could not check photo slides for this link.'
    })
  }
})

// Download resolution
app.post('/api/download', async (request, response) => {
  const url = typeof request.body?.url === 'string'
    ? request.body.url.trim()
    : ''

  const mode = request.body?.mode === 'audio' ? 'audio' : 'video'
  const quality = ['standard', 'hd', 'max'].includes(request.body?.quality)
    ? request.body.quality
    : 'hd'

  if (!url || !isSupportedUrl(url)) {
    return response.status(400).json({
      error: 'Please enter a valid HTTPS link from a supported platform.'
    })
  }

  try {
    let media

    if (isTikTokUrl(url)) {
      try {
        media = await resolveTikTok(url, quality, mode)
      } catch (error) {
        console.warn('TikTok primary resolver failed:', error.message)
        try {
          const fallback = await ttdl(url)
          const rawUrl = mode === 'audio'
            ? fallback?.audio?.[0]
            : fallback?.video?.[0]
          if (typeof rawUrl === 'string' && await isPublicHttpsUrl(rawUrl)) {
            media = {
              url: rawUrl,
              filename: `tikclip-${mode}.${mode === 'audio' ? 'mp3' : 'mp4'}`
            }
          }
        } catch (fallbackErr) {
          console.warn('TikTok fallback resolver failed:', fallbackErr.message)
        }
      }
    } else if (isInstagramUrl(url)) {
      try {
        media = await resolveInstagram(url, mode)
      } catch (error) {
        console.warn('Instagram resolver failed:', error.message)
      }
    } else if (isFacebookUrl(url)) {
      try {
        media = await resolveFacebook(url, quality, mode)
      } catch (error) {
        console.warn('Facebook resolver failed:', error.message)
      }
    } else if (isTwitterUrl(url)) {
      try {
        media = await resolveTwitter(url, quality, mode)
      } catch (error) {
        console.warn('X resolver failed:', error.message)
      }
    }

    if (!media) {
      media = await resolveCobalt(url, quality, mode)
    }

    if (media.images) {
      return response.json({ images: media.images })
    }

    const downloadUrl = new URL('/api/media', request.protocol + '://' + request.get('host'))
    downloadUrl.searchParams.set('source', media.url)
    downloadUrl.searchParams.set('type', mode)

    return response.json({
      downloadUrl: downloadUrl.pathname + downloadUrl.search,
      filename: media.filename
    })
  } catch (error) {
    console.error('Download resolution failed:', error.message)

    return response.status(502).json({
      error: error.message || 'Could not resolve this media link.'
    })
  }
})

async function fetchPublicMedia(initialUrl, maxRedirects = 3) {
  let currentUrl = initialUrl

  for (let i = 0; i <= maxRedirects; i++) {
    const res = await fetch(currentUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0 TikClip/1.0' },
      signal: AbortSignal.timeout(60000),
      redirect: 'manual'
    })

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location')
      if (!location || i === maxRedirects) {
        throw new Error('Too many redirects from media server.')
      }

      const nextUrl = new URL(location, currentUrl).href
      if (!await isPublicHttpsUrl(nextUrl)) {
        throw new Error('Media server redirected to an invalid URL.')
      }

      currentUrl = nextUrl
      continue
    }

    return res
  }

  throw new Error('Could not resolve media redirects.')
}

// Stream the resolved media to the user
app.get('/api/media', async (request, response) => {
  const source = typeof request.query.source === 'string'
    ? request.query.source
    : ''

  const type = request.query.type === 'audio' ? 'audio' : 'video'

  if (!source || !await isPublicHttpsUrl(source)) {
    return response.status(400).json({
      error: 'Invalid media URL.'
    })
  }

  try {
    const media = await fetchPublicMedia(source)

    if (!media.ok || !media.body) {
      return response.status(502).json({
        error: `Media server returned HTTP ${media.status}.`
      })
    }

    response.setHeader(
      'Content-Type',
      type === 'audio' ? 'audio/mpeg' : 'video/mp4'
    )

    response.setHeader(
      'Content-Disposition',
      `attachment; filename="tikclip-${type}.${type === 'audio' ? 'mp3' : 'mp4'}"`
    )

    const length = media.headers.get('content-length')
    if (length) response.setHeader('Content-Length', length)

    await pipeline(Readable.fromWeb(media.body), response)
  } catch (error) {
    if (!response.headersSent) {
      response.status(502).json({
        error: 'Could not stream the media. Please try another link.'
      })
    } else {
      response.destroy(error)
    }
  }
})

// Serve the frontend in production
if (process.env.NODE_ENV === 'production') {
  app.use(express.static(path.join(root, 'dist')))

  app.use((_request, response) => {
    response.sendFile(path.join(root, 'dist', 'index.html'))
  })
}

export default app

if (
  process.env.NODE_ENV !== 'production' &&
  !process.env.VERCEL
) {
  app.listen(port, () => {
    console.log(`TikClip API running at http://localhost:${port}`)
  })
}
