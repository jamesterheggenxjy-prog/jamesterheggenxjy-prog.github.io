const rail = document.createElement('aside')
rail.className = 'post-outline-rail'
const panel = document.createElement('details')
panel.className = 'post-outline'
panel.innerHTML = `<summary aria-label="文章小节">
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-width="1.7" stroke-linecap="round" aria-hidden="true">
    <path d="M9 6h11M9 12h11M9 18h11M4 6h.1M4 12h.1M4 18h.1" />
  </svg>
</summary><nav aria-label="文章小节"><ul></ul></nav>`
rail.append(panel)

const list = panel.querySelector('ul')
const chineseNumbers = '一二三四五六七八九'

function articleHeadingNumber(heading, counters) {
  const depth = Number(heading.localName[1]) - 2
  counters[depth]++
  counters.fill(0, depth + 1)
  if (depth > 0) return counters.slice(0, depth + 1).filter(Boolean).join('.') + ' '

  const number = counters[0]
  const tens = Math.floor(number / 10)
  const ones = chineseNumbers[(number % 10) - 1] ?? ''
  const prefix = tens ? (tens === 1 ? '' : chineseNumbers[tens - 1]) + '十' : ''
  return prefix + ones + '、'
}

panel.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && panel.open) {
    event.stopPropagation()
    panel.open = false
    panel.querySelector('summary').focus()
  }
})

let currentArticle
let currentPath

function followMovedSection() {
  if (!location.hash) return
  let id
  try {
    id = decodeURIComponent(location.hash.slice(1))
  } catch {
    return
  }
  const destination = document.getElementById(id)?.dataset.movedSection
  if (destination) location.replace(new URL(destination, location.href))
}

function updateOutline() {
  const article = document.querySelector('.view-box .content')
  // The existing published article still carries the previous chapter's old navigation link.
  if (location.pathname.endsWith('/microarch-04d-spectre-v1.html')) {
    const previous = article?.querySelector('.article-nav a[rel="prev"][href$="microarch-06d-core-scheduling.html"]')
    if (previous) {
      previous.setAttribute('href', './microarch-07a-rowhammer.html')
      previous.querySelector('strong').textContent = 'DRAM 行被反复打开时，邻近数据为何会翻转'
    }
  }
  const renderedPage = article?.querySelector('h2[id], h3[id], h4[id]')
  if (renderedPage === currentArticle && location.pathname === currentPath &&
      (rail.isConnected || !renderedPage)) return

  currentArticle = renderedPage
  currentPath = location.pathname
  followMovedSection()
  panel.open = false
  const entries = []
  const numberedArticle = /\/posts\/microarch-(?!00-intro(?:\.html)?$|05-sources(?:\.html)?$)[^/]+$/.test(location.pathname)
  const counters = [0, 0, 0]
  for (const heading of article?.querySelectorAll('h2[id], h3[id], h4[id]') ?? []) {
    const label = heading.cloneNode(true)
    label.querySelectorAll('.header-anchor, .outline-heading-number').forEach((node) => node.remove())
    const title = label.textContent.trim()
    if (!title) continue

    const number = numberedArticle && !/^(参考文献|参考资料|延伸阅读)$/.test(title)
      ? articleHeadingNumber(heading, counters)
      : ''
    if (number) {
      const prefix = heading.querySelector('.outline-heading-number') ?? document.createElement('span')
      prefix.className = 'outline-heading-number'
      prefix.textContent = number
      if (!prefix.isConnected) heading.prepend(prefix)
    }

    const entry = document.createElement('li')
    const link = document.createElement('a')
    link.href = '#' + encodeURIComponent(heading.id)
    link.className = 'level-' + heading.localName
    link.textContent = number + title
    entry.append(link)
    entries.push(entry)
  }
  list.replaceChildren(...entries)
  if (entries.length) {
    if (!rail.isConnected) document.body.append(rail)
  } else {
    rail.remove()
  }
}

const stylesheet = document.createElement('link')
stylesheet.rel = 'stylesheet'
stylesheet.href = new URL('./post-outline.css?v=5', import.meta.url)
stylesheet.addEventListener('load', () => {
  updateOutline()
  window.addEventListener('hashchange', followMovedSection)
  new MutationObserver(updateOutline).observe(document.body, { childList: true, subtree: true })
})
document.head.append(stylesheet)
