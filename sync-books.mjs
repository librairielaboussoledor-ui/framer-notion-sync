// Lit la base Notion des livres, télécharge les couvertures et écrit :
//   docs/books.json     (la liste des livres)
//   docs/images/*.jpg   (les couvertures, redimensionnées)
// Le carrousel Framer lit ensuite books.json via GitHub Pages.
//
// Variables : NOTION_TOKEN, BOOKS_DATABASE_ID, DRY_RUN ("true" = ne rien écrire)

import { mkdir, readdir, rm, writeFile, access } from "node:fs/promises"
import { createHash } from "node:crypto"
import path from "node:path"

// ======================= RÉGLAGES À ADAPTER =======================
const PROPS = {
    title: "Title",
    subtitle: "Sous-titre",
    summary: "Résumé",
    link: "Lien",
    image: "Image",
    order: "Ordre",
    slug: "Slug",
}
const IMAGE_WIDTH = 800 // largeur maximale des couvertures, en pixels
// ==================================================================

const { NOTION_TOKEN, BOOKS_DATABASE_ID } = process.env
const DRY_RUN = process.env.DRY_RUN === "true"
const OUT_DIR = "docs"
const IMG_DIR = path.join(OUT_DIR, "images")

if (!BOOKS_DATABASE_ID) {
    console.log("[Livres] ignoré : BOOKS_DATABASE_ID non défini.")
    process.exit(0)
}
if (!NOTION_TOKEN) {
    console.error("Variable manquante : NOTION_TOKEN")
    process.exit(1)
}

let sharp = null
try {
    sharp = (await import("sharp")).default
} catch {
    console.warn("[Livres] sharp indisponible : les images ne seront pas redimensionnées.")
}

const norm = (s) =>
    String(s ?? "")
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .trim()

const slugify = (s) =>
    norm(s)
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")

const exists = (p) =>
    access(p).then(
        () => true,
        () => false
    )

// ---------- Notion ----------

async function fetchNotionPages() {
    const pages = []
    let cursor
    do {
        const res = await fetch(
            `https://api.notion.com/v1/databases/${BOOKS_DATABASE_ID}/query`,
            {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${NOTION_TOKEN}`,
                    "Notion-Version": "2022-06-28",
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({ page_size: 100, start_cursor: cursor }),
            }
        )
        if (!res.ok) throw new Error(`Notion ${res.status} : ${await res.text()}`)
        const data = await res.json()
        pages.push(...data.results)
        cursor = data.has_more ? data.next_cursor : undefined
    } while (cursor)
    return pages.filter((p) => !p.archived && !p.in_trash)
}

function findProp(properties, name) {
    const key = Object.keys(properties).find((k) => norm(k) === norm(name))
    return key ? properties[key] : undefined
}

const plain = (richText) => (richText || []).map((t) => t.plain_text).join("")

function propText(p) {
    switch (p?.type) {
        case "title":
            return plain(p.title)
        case "rich_text":
            return plain(p.rich_text)
        case "select":
            return p.select?.name ?? ""
        case "number":
            return p.number == null ? "" : String(p.number)
        case "url":
            return p.url ?? ""
        default:
            return ""
    }
}

function firstFileUrl(p) {
    if (p?.type !== "files" || !p.files?.length) return null
    const f = p.files[0]
    return f.type === "file" ? f.file.url : f.external?.url ?? null
}

// ---------- Images ----------

// Le nom du fichier dépend de l'identité de l'image dans Notion (et pas de son lien temporaire),
// donc une image n'est téléchargée qu'une seule fois.
async function saveImage(url, slug) {
    const u = new URL(url)
    const hash = createHash("sha1").update(u.pathname).digest("hex").slice(0, 10)
    let ext = sharp ? ".jpg" : path.extname(u.pathname).toLowerCase()
    if (!/^\.(jpe?g|png|webp|gif|avif)$/.test(ext)) ext = ".jpg"
    const file = `${slug}-${hash}${ext}`
    const target = path.join(IMG_DIR, file)

    if (!DRY_RUN && !(await exists(target))) {
        const res = await fetch(url)
        if (!res.ok) throw new Error(`téléchargement image ${res.status}`)
        let buffer = Buffer.from(await res.arrayBuffer())
        if (sharp) {
            buffer = await sharp(buffer)
                .rotate()
                .resize({ width: IMAGE_WIDTH, withoutEnlargement: true })
                .jpeg({ quality: 82 })
                .toBuffer()
        }
        await writeFile(target, buffer)
    }
    return { rel: `images/${file}`, file }
}

// ---------- Programme principal ----------

const pages = await fetchNotionPages()
console.log(`[Livres] Notion : ${pages.length} livre(s) trouvé(s).`)

if (!DRY_RUN) await mkdir(IMG_DIR, { recursive: true })

const books = []
const usedFiles = new Set()
const seen = new Set()

for (const page of pages) {
    const titleProp = Object.values(page.properties).find((p) => p.type === "title")
    const title = propText(findProp(page.properties, PROPS.title) ?? titleProp)
    const slug =
        slugify(propText(findProp(page.properties, PROPS.slug))) || slugify(title)

    if (!slug) {
        console.warn(`[Livres] Page sans titre ni slug ignorée (${page.id}).`)
        continue
    }
    if (seen.has(slug)) {
        console.warn(`[Livres] Slug en double ignoré : "${slug}"`)
        continue
    }
    seen.add(slug)

    let image
    const imageUrl = firstFileUrl(findProp(page.properties, PROPS.image))
    if (imageUrl) {
        try {
            const saved = await saveImage(imageUrl, slug)
            image = saved.rel
            usedFiles.add(saved.file)
        } catch (error) {
            console.warn(`[Livres] Image ignorée pour "${slug}" : ${error.message}`)
        }
    } else {
        console.warn(`[Livres] Aucune image pour "${slug}".`)
    }

    const order = Number(propText(findProp(page.properties, PROPS.order)).replace(",", "."))

    books.push({
        id: slug,
        title,
        subtitle: propText(findProp(page.properties, PROPS.subtitle)),
        summary: propText(findProp(page.properties, PROPS.summary)),
        link: propText(findProp(page.properties, PROPS.link)) || null,
        order: Number.isFinite(order) ? order : 0,
        image: image ?? null,
    })
}

books.sort((a, b) => a.order - b.order || a.title.localeCompare(b.title, "fr"))

console.log(`[Livres] ${books.length} livre(s) à publier :`)
for (const b of books) console.log(`  - ${b.order} · ${b.title} ${b.image ? "(image OK)" : "(sans image)"}`)

if (DRY_RUN) {
    console.log("[Livres] Mode test (DRY_RUN) : rien n'a été écrit.")
    process.exit(0)
}

// Garde-fou : si Notion ne renvoie rien, on ne vide pas le fichier existant.
if (pages.length === 0) {
    console.warn("[Livres] Notion renvoie 0 livre : fichier existant conservé.")
    process.exit(0)
}

await writeFile(
    path.join(OUT_DIR, "books.json"),
    JSON.stringify({ books }, null, 2) + "\n"
)

// Supprime les images qui ne sont plus utilisées.
for (const file of await readdir(IMG_DIR)) {
    if (!usedFiles.has(file)) await rm(path.join(IMG_DIR, file))
}
console.log("[Livres] docs/books.json mis à jour.")
