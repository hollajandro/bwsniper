function noteText(value) {
  if (typeof value === 'string') return value.trim()
  if (Array.isArray(value)) return value.map(noteText).filter(Boolean).join('\n')
  if (!value || typeof value !== 'object') return ''
  return ['text', 'note', 'notes', 'body', 'content', 'description', 'value']
    .map(key => noteText(value[key])).find(Boolean) || ''
}

const NOTE_FIELDS = [
  'publicNotes', 'sellerNotes', 'sellerNote', 'seller_notes', 'auctionNotes',
  'auctionNote', 'itemNotes', 'itemNote', 'conditionNotes', 'conditionNote',
  'inspectionNotes', 'inspectionNote', 'notes', 'note', 'comments', 'comment',
]

export function sellerNotesFor(...listings) {
  for (const listing of listings) {
    for (const source of [listing, listing?.auction, listing?.data]) {
      for (const record of [source?.item, source?.product, source]) {
        for (const key of NOTE_FIELDS) {
          const text = noteText(record?.[key])
          if (text) return text
        }
      }
    }
  }
  return ''
}

export function SellerNotes({ listing, fallback }) {
  const notes = sellerNotesFor(listing, fallback)
  if (!notes) return null
  return (
    <section>
      <h3 className="text-xs font-semibold text-gray-400 uppercase tracking-wide mb-1">Seller Notes</h3>
      <p className="text-sm text-gray-300 whitespace-pre-line break-words leading-relaxed">{notes}</p>
    </section>
  )
}
