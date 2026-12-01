const panel = document.createElement('details')
panel.className = 'post-outline'
panel.innerHTML = `<summary aria-label="文章小节">
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-width="1.7" stroke-linecap="round" aria-hidden="true">
    <path d="M9 6h11M9 12h11M9 18h11M4 6h.1M4 12h.1M4 18h.1" />
  </svg>
</summary><nav aria-label="文章小节"><ul></ul></nav>`

const list = panel.querySelector('ul')
panel.addEventListener('click', (event) => {
  if (event.target.closest('a')) panel.open = false
})
panel.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && panel.open) {
    event.stopPropagation()
    panel.open = false
    panel.querySelector('summary').focus()
  }
})

let currentArticle
let currentPath
function updateOutline() {
  const article = document.querySelector('.view-box .content')
  const renderedPage = article?.querySelector('h2[id], h3[id], h4[id]')
  if (renderedPage === currentArticle && location.pathname === currentPath) return

  currentArticle = renderedPage
  currentPath = location.pathname
  panel.open = false
  const entries = []
  for (const heading of article?.querySelectorAll('h2[id], h3[id], h4[id]') ?? []) {
    const label = heading.cloneNode(true)
    label.querySelectorAll('.header-anchor').forEach((anchor) => anchor.remove())
    const title = label.textContent.trim()
    if (!title) continue

    const entry = document.createElement('li')
    const link = document.createElement('a')
    link.href = '#' + encodeURIComponent(heading.id)
    link.className = 'level-' + heading.localName
    link.textContent = title
    entry.append(link)
    entries.push(entry)
  }
  list.replaceChildren(...entries)
  if (entries.length && !panel.isConnected) document.body.append(panel)
  if (!entries.length) panel.remove()
}

const stylesheet = document.createElement('link')
stylesheet.rel = 'stylesheet'
stylesheet.href = new URL('./post-outline.css', import.meta.url)
stylesheet.addEventListener('load', () => {
  updateOutline()
  new MutationObserver(updateOutline).observe(document.body, { childList: true, subtree: true })
})
document.head.append(stylesheet)
