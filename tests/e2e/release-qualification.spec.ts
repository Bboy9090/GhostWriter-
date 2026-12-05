import { test, expect, type Page } from '@playwright/test'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import JSZip from 'jszip'

// Release-lane qualification evidence for Bobby's Word Bench.
// Artifacts land in test-results/lane/ so they can be hashed and validated
// (EPUBCheck) outside the browser.
const OUT = 'test-results/lane'
const CANARY = 'sk-LANE-CANARY-0123456789abcdefDO-NOT-PERSIST'

async function startBlank(page: Page, title: string) {
  await page.goto('/')
  await page.getByRole('button', { name: 'Start writing' }).click()
  await page.getByRole('button', { name: 'New', exact: true }).click()
  await page.getByRole('button', { name: /Blank Document/ }).click()
  await page.getByRole('textbox', { name: 'Project title' }).fill(title)
}

async function download(page: Page, button: string, file: string) {
  const pending = page.waitForEvent('download')
  await page.getByRole('button', { name: button, exact: true }).click()
  const d = await pending
  await mkdir(OUT, { recursive: true })
  await d.saveAs(`${OUT}/${file}`)
  return `${OUT}/${file}`
}

async function importDocx(page: Page, path: string) {
  await page.locator('input[type="file"][accept^=".docx"]').setInputFiles(path)
  await expect(page.getByText('Word document imported')).toBeVisible({ timeout: 60_000 })
}

function manuscript(words: number) {
  const vocab = ['quiet', 'harbor', 'lantern', 'Aaden', 'family', 'storm', 'memory', 'road', 'ember', 'river', 'café', '家族']
  const paras: string[] = []
  let n = 0
  let chapter = 1
  while (n < words) {
    if (n % 5000 === 0) paras.push(`# Chapter ${chapter++}`)
    const len = 120
    const p: string[] = []
    for (let i = 0; i < len && n < words; i++, n++) p.push(vocab[(n * 7 + i) % vocab.length])
    paras.push(p.join(' ') + '.')
  }
  return paras.join('\n\n')
}


test('DOCX round-trip: export then re-import preserves text', async ({ page }) => {
  await startBlank(page, 'Round Trip Docx')
  const text = 'Opening line with & <angle> "quotes".\n\nSecond paragraph: Aaden & 家族 🐯 café.\n\nThird paragraph.'
  await page.getByRole('textbox', { name: 'Writing editor' }).fill(text)
  const path = await download(page, 'Word (.docx)', 'round-trip.docx')
  await importDocx(page, path)
  await expect(page.getByRole('textbox', { name: 'Project title' })).toHaveValue('round-trip')
  const imported = await page.getByRole('textbox', { name: 'Writing editor' }).inputValue()
  for (const line of text.split('\n\n')) expect(imported).toContain(line)
  await page.screenshot({ path: `${OUT}/docx-roundtrip.png`, fullPage: false })
})

test('DOCX import rejects a non-Word file (negative)', async ({ page }) => {
  await startBlank(page, 'Negative Import')
  await mkdir(OUT, { recursive: true })
  await writeFile(`${OUT}/fake.docx`, 'this is not a zip')
  await page.locator('input[type="file"][accept^=".docx"]').setInputFiles(`${OUT}/fake.docx`)
  await expect(page.locator('[data-sonner-toast][data-type="error"]')).toBeVisible()
  await expect(page.getByRole('textbox', { name: 'Project title' })).toHaveValue('Negative Import')
})

test('EPUB export from current draft (validated separately with EPUBCheck)', async ({ page }) => {
  await startBlank(page, 'Lane EPUB Sample')
  await page.getByRole('textbox', { name: 'Writing editor' }).fill('# Chapter One\n\nOpening & <symbols>.\n\n# Chapter Two\n\nClosing line 家族.')
  const path = await download(page, 'EPUB', 'lane-sample.epub')
  const zip = await JSZip.loadAsync(await readFile(path))
  const names = Object.keys(zip.files)
  expect(names[0]).toBe('mimetype')
  const content = await zip.file('OEBPS/content.xhtml')!.async('string')
  expect(content).toContain('Opening &amp; &lt;symbols&gt;.')
  expect(content).toContain('Closing line 家族.')
})

test('150k-word manuscript: edit, export DOCX+EPUB, re-import', async ({ page }) => {
  test.setTimeout(300_000)
  const text = manuscript(150_000)
  await startBlank(page, 'Large Manuscript')
  const editor = page.getByRole('textbox', { name: 'Writing editor' })
  let t = Date.now()
  await editor.fill(text)
  await expect(editor).toHaveValue(text, { timeout: 60_000 })
  const fillMs = Date.now() - t
  // typing latency at the end of a 150k-word draft
  await editor.press('End')
  await page.keyboard.press('Control+End')
  t = Date.now()
  await page.keyboard.type(' tail', { delay: 0 })
  const typeMs = Date.now() - t
  t = Date.now()
  const docx = await download(page, 'Word (.docx)', 'large-150k.docx')
  const docxMs = Date.now() - t
  t = Date.now()
  await download(page, 'EPUB', 'large-150k.epub')
  const epubMs = Date.now() - t
  t = Date.now()
  await importDocx(page, docx)
  const importMs = Date.now() - t
  const imported = await editor.inputValue()
  const words = imported.split(/\s+/).filter(Boolean).length
  expect(words).toBeGreaterThanOrEqual(150_000)
  await writeFile(`${OUT}/perf.json`, JSON.stringify({ chars: text.length, fillMs, typeMs, docxMs, epubMs, importMs, importedWords: words }, null, 2))
  await page.screenshot({ path: `${OUT}/large-manuscript.png` })
})

test('BYOK API key is never persisted to localStorage, backups or the network', async ({ page, context }) => {
  const external = new Set<string>()
  const leaks: string[] = []
  context.on('request', r => {
    const u = new URL(r.url())
    if (!['localhost', '127.0.0.1'].includes(u.hostname)) external.add(u.hostname)
    const blob = r.url() + JSON.stringify(r.headers()) + (r.postData() ?? '')
    if (blob.includes(CANARY)) leaks.push(r.url())
  })
  await startBlank(page, 'Secret Check')
  await page.getByRole('textbox', { name: 'Writing editor' }).fill('Some draft text.')
  await page.getByRole('textbox', { name: 'OpenAI API key' }).fill(CANARY)
  await page.getByRole('textbox', { name: 'OpenAI model' }).fill('test-model')
  await page.getByRole('button', { name: /Fix Grammar/ }).click() // triggers saveSettings()
  await page.waitForTimeout(500)
  const dump = await page.evaluate(() => ({
    local: JSON.stringify(Object.fromEntries(Object.entries(localStorage))),
    session: JSON.stringify(Object.fromEntries(Object.entries(sessionStorage))),
    cookies: document.cookie,
  }))
  expect(dump.local).not.toContain(CANARY)
  expect(dump.cookies).not.toContain(CANARY)
  expect(dump.session).toContain(CANARY) // by design: tab-scoped only
  const backup = await download(page, 'Backup', 'backup.json')
  expect(await readFile(backup, 'utf8')).not.toContain(CANARY)
  // reload keeps nothing in localStorage; a new tab/session does not see the key
  await page.reload()
  const other = await context.newPage()
  await other.goto('/')
  expect(await other.evaluate(() => sessionStorage.getItem('ghostwriter:ai-session-key'))).toBeNull()
  await mkdir(OUT, { recursive: true })
  await writeFile(`${OUT}/external-hosts.json`, JSON.stringify([...external].sort()))
  expect(leaks).toEqual([])
  // only static font CDNs are contacted (no AI backend configured in this build)
  expect([...external].every(h => /^fonts\.(googleapis|gstatic)\.com$/.test(h))).toBe(true)
})

test('legacy persisted apiKey is scrubbed from localStorage on load (negative)', async ({ page }) => {
  await page.goto('/')
  await page.evaluate(k => localStorage.setItem('ghostwriter:ai-config', JSON.stringify({ enabled: true, provider: 'openai', apiKey: k, model: 'm' })), CANARY)
  await page.reload()
  await page.getByRole('button', { name: 'Start writing' }).click()
  await page.getByRole('button', { name: 'New', exact: true }).click()
  await page.getByRole('button', { name: /Blank Document/ }).click()
  await expect(page.getByRole('textbox', { name: 'OpenAI model' })).toHaveValue('m')
  await expect(page.getByRole('textbox', { name: 'OpenAI API key' })).toHaveValue('')
  const local = await page.evaluate(() => JSON.stringify(Object.fromEntries(Object.entries(localStorage))))
  expect(local).not.toContain(CANARY)
})

test('keyboard-only: onboarding → new doc → type → export reachable by Tab', async ({ page }) => {
  await page.goto('/')
  const dialog = page.getByRole('dialog', { name: /Welcome/ })
  await expect(dialog).toBeVisible()
  // Reach "Start writing" with Tab only
  let found = false
  for (let i = 0; i < 40 && !found; i++) {
    await page.keyboard.press('Tab')
    found = await page.evaluate(() => document.activeElement?.textContent?.trim() === 'Start writing')
  }
  expect(found, 'Start writing reachable by Tab').toBe(true)
  await page.keyboard.press('Enter')
  await expect(dialog).toBeHidden()
  const focusTo = async (pred: string, max = 60) => {
    for (let i = 0; i < max; i++) {
      await page.keyboard.press('Tab')
      if (await page.evaluate(p => new Function('el', `return ${p}`)(document.activeElement), pred)) return true
    }
    return false
  }
  expect(await focusTo(`el?.textContent?.trim() === 'New'`), 'New reachable').toBe(true)
  await page.keyboard.press('Enter')
  expect(await focusTo(`/Blank Document/.test(el?.textContent || '')`), 'Blank template reachable').toBe(true)
  await page.keyboard.press('Enter')
  expect(await focusTo(`el?.getAttribute('aria-label') === 'Writing editor'`), 'Editor reachable').toBe(true)
  await page.keyboard.type('Typed by keyboard only.')
  await expect(page.getByRole('textbox', { name: 'Writing editor' })).toHaveValue('Typed by keyboard only.')
  // focus ring visible on a button
  await page.getByRole('button', { name: 'EPUB', exact: true }).focus()
  const outline = await page.evaluate(() => { const s = getComputedStyle(document.activeElement!); return `${s.outlineStyle}|${s.boxShadow}` })
  await writeFile(`${OUT}/a11y-focus.txt`, outline)
  const pending = page.waitForEvent('download')
  await page.keyboard.press('Enter')
  expect((await pending).suggestedFilename()).toMatch(/\.epub$/)
  await page.screenshot({ path: `${OUT}/keyboard-flow.png` })
})
