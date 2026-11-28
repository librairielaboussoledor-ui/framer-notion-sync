// Synchronise une base Notion vers une collection du CMS Framer, puis publie le site
// uniquement s'il y a eu un changement.
//
// Variables d'environnement attendues (stockées dans les "secrets" GitHub) :
//   NOTION_TOKEN, NOTION_DATABASE_ID, FRAMER_API_KEY, FRAMER_PROJECT_URL
// Optionnelles : FRAMER_COLLECTION, DRY_RUN ("true" = ne rien écrire), DELETE_MISSING ("false" = ne rien supprimer)

import { connect } from "framer-api"

// ======================= RÉGLAGES À ADAPTER =======================
const COLLECTION_NAME = process.env.FRAMER_COLLECTION || "Evenement"

// Champ texte du CMS qui mémorise la dernière modification Notion de chaque événement.
// À créer à la main dans la collection (type : Plain text / Texte simple).
const VERSION_FIELD = "Notion version"

// Propriété Notion utilisée pour le slug (sinon on le déduit du titre).
const SLUG_PROPERTY = "Slug"

// [nom de la propriété Notion, nom du champ dans le CMS Framer]
// Le script lit le type du champ Framer et convertit la valeur Notion en conséquence.
const MAPPING = [
    ["Title", "Title"],
    ["Date", "Date"],
    ["Heure de début", "Heure de début"],
    ["Catégorie", "Catégorie"],
    ["Image", "Image"],
    ["Description", "Description"],
    ["Lien de réservation", "Lien de réservation"],
    ["Tarif", "Tarif"],
    ["À la une", "À la une"],
]
// ==================================================================

const {
    NOTION_TOKEN,
    NOTION_DATABASE_ID,
    FRAMER_API_KEY,
    FRAMER_PROJECT_URL,
} = process.env
const DRY_RUN = process.env.DRY_RUN === "true"
const DELETE_MISSING = process.env.DELETE_MISSING !== "false"

for (const [name, value] of Object.entries({
    NOTION_TOKEN,
    NOTION_DATABASE_ID,
    FRAMER_API_KEY,
    FRAMER_PROJECT_URL,
})) {
    if (!value) {
        console.error(`Variable manquante : ${name}`)
        process.exit(1)
    }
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

const escapeHtml = (s) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")

// ---------- Notion ----------

async function fetchNotionPages() {
    const pages = []
    let cursor
    do {
        const res = await fetch(
            `https://api.notion.com/v1/databases/${NOTION_DATABASE_ID}/query`,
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
        case "multi_select":
            return p.multi_select.map((s) => s.name).join(", ")
        case "number":
            return p.number == null ? "" : String(p.number)
        case "url":
            return p.url ?? ""
        case "email":
            return p.email ?? ""
        case "phone_number":
            return p.phone_number ?? ""
        case "date":
            return p.date?.start ?? ""
        case "checkbox":
            return p.checkbox ? "true" : "false"
        default:
            return ""
    }
}

function firstFileUrl(p) {
    if (p?.type !== "files" || !p.files?.length) return null
    const f = p.files[0]
    return f.type === "file" ? f.file.url : f.external?.url ?? null
}

// Convertit une propriété Notion vers le type du champ Framer.
// Renvoie undefined si le type n'est pas géré (le champ est alors ignoré).
function convert(fieldType, p) {
    switch (fieldType) {
        case "string":
            return propText(p)
        case "number": {
            const n = Number(propText(p).replace(",", "."))
            return Number.isFinite(n) ? n : null
        }
        case "boolean":
            return p?.type === "checkbox" ? p.checkbox : propText(p) === "true"
        case "link":
            return propText(p) || null
        case "date": {
            const start = p?.type === "date" ? p.date?.start : propText(p)
            if (!start) return null
            return start.length === 10 ? `${start}T00:00:00.000Z` : start
        }
        case "image":
            return firstFileUrl(p)
        case "formattedText": {
            const text = propText(p)
            if (!text) return ""
            return text
                .split(/\n+/)
                .map((line) => `<p>${escapeHtml(line)}</p>`)
                .join("")
        }
        default:
            return undefined
    }
}

// ---------- Synchronisation ----------

const pages = await fetchNotionPages()
console.log(`Notion : ${pages.length} événement(s) trouvé(s).`)

const framer = await connect(FRAMER_PROJECT_URL, FRAMER_API_KEY)

try {
    const collections = await framer.getCollections()
    const collection = collections.find(
        (c) => norm(c.name) === norm(COLLECTION_NAME)
    )
    if (!collection) {
        throw new Error(
            `Collection "${COLLECTION_NAME}" introuvable. Collections disponibles : ${collections
                .map((c) => c.name)
                .join(", ")}`
        )
    }

    const fields = await collection.getFields()
    const fieldByName = new Map(fields.map((f) => [norm(f.name), f]))

    const versionField = fieldByName.get(norm(VERSION_FIELD))
    if (!versionField || versionField.type !== "string") {
        throw new Error(
            `Il faut un champ texte simple nommé "${VERSION_FIELD}" dans la collection. Champs trouvés : ${fields
                .map((f) => `${f.name} (${f.type})`)
                .join(", ")}`
        )
    }

    const mapped = []
    for (const [notionName, framerName] of MAPPING) {
        const field = fieldByName.get(norm(framerName))
        if (!field) {
            console.warn(`Champ Framer introuvable, ignoré : "${framerName}"`)
            continue
        }
        mapped.push({ notionName, field })
    }

    const existing = await collection.getItems()
    const bySlug = new Map(existing.map((i) => [i.slug, i]))

    const toWrite = []
    const seen = new Set()
    let unchanged = 0

    for (const page of pages) {
        const titleProp = Object.values(page.properties).find(
            (p) => p.type === "title"
        )
        const slugProp = findProp(page.properties, SLUG_PROPERTY)
        const slug =
            slugify(propText(slugProp)) || slugify(propText(titleProp))

        if (!slug) {
            console.warn(`Page sans titre ni slug ignorée (${page.id}).`)
            continue
        }
        if (seen.has(slug)) {
            console.warn(`Slug en double ignoré : "${slug}"`)
            continue
        }
        seen.add(slug)

        const version = page.last_edited_time
        const current = bySlug.get(slug)
        if (current?.fieldData?.[versionField.id]?.value === version) {
            unchanged++
            continue
        }

        const fieldData = {}
        for (const { notionName, field } of mapped) {
            const prop = findProp(page.properties, notionName)
            if (!prop) {
                console.warn(
                    `Propriété Notion introuvable pour "${slug}" : "${notionName}"`
                )
                continue
            }
            const value = convert(field.type, prop)
            if (value === undefined) {
                console.warn(
                    `Type non géré (${field.type}) pour le champ "${field.name}", ignoré.`
                )
                continue
            }
            fieldData[field.id] = { type: field.type, value }
        }
        fieldData[versionField.id] = { type: "string", value: version }

        const item = { slug, draft: false, fieldData }
        if (current) item.id = current.id
        toWrite.push({ item, isNew: !current })
    }

    let toDelete = []
    if (DELETE_MISSING) {
        if (pages.length === 0) {
            console.warn("Notion renvoie 0 événement : aucune suppression par sécurité.")
        } else {
            toDelete = existing.filter((i) => !seen.has(i.slug))
        }
    }

    const added = toWrite.filter((w) => w.isNew).length
    const updated = toWrite.length - added
    console.log(
        `Plan : ${added} ajout(s), ${updated} modification(s), ${toDelete.length} suppression(s), ${unchanged} inchangé(s).`
    )
    for (const w of toWrite)
        console.log(`  ${w.isNew ? "+" : "~"} ${w.item.slug}`)
    for (const i of toDelete) console.log(`  - ${i.slug}`)

    if (DRY_RUN) {
        console.log("Mode test (DRY_RUN) : rien n'a été écrit ni publié.")
    } else if (toWrite.length + toDelete.length === 0) {
        console.log("Rien à faire.")
    } else {
        if (toWrite.length) await collection.addItems(toWrite.map((w) => w.item))
        if (toDelete.length) await collection.removeItems(toDelete.map((i) => i.id))

        // On ne publie que si le script a modifié le CMS.
        const changes = await framer.getChangedPaths()
        console.log("Changements détectés par Framer :", JSON.stringify(changes))
        const result = await framer.publish()
        await framer.deploy(result.deployment.id)
        console.log("Site publié.")
    }
} finally {
    await framer.disconnect()
}
