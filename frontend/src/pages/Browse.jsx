/**
 * Browse.jsx — Browse live BuyWander auctions with filters and inline sniping.
 *
 * Features:
 *   - Location dropdown (fetched from /auctions/locations/list)
 *   - Condition multi-select checkboxes
 *   - Price range (min/max retail)
 *   - Quick-filter buttons (No Reserve, Ending Today)
 *   - Sort + keyword search
 *   - Auction detail modal: description, seller notes, bid history
 *   - "Snipe This" modal: login selector, bid amount, snipe_seconds → POST /snipes
 *   - Pagination
 */
import { useState, useEffect, useLayoutEffect, useCallback, useRef, useMemo } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useApi, fmtApiError } from '../hooks/useApi'
import { useWebSocket } from '../hooks/useWebSocket'
import { useAuth } from '../context/AuthContext'
import { buyWanderAuctionUrl, buyWanderOfferUrl } from '../utils/buywander'
import { getAllImgs } from '../utils/images'
import { DialogPanel, activateOnEnterOrSpace } from '../components/a11y'
import { SellerNotes, sellerNotesFor } from '../components/SellerNotes'

const LEGACY_SORTS = [
  { value: 'EndingSoonest',       label: 'Ending Soonest' },
  { value: 'NewArrivals',         label: 'New Arrivals' },
  { value: 'CurrentPriceLowest',  label: 'Price ↑' },
  { value: 'CurrentPriceHighest', label: 'Price ↓' },
  { value: 'RetailPriceLowest',   label: 'Retail ↑' },
  { value: 'RetailPriceHighest',  label: 'Retail ↓' },
  { value: 'BidsLowest',          label: 'Bids ↑' },
  { value: 'BidsHighest',         label: 'Bids ↓' },
]

const SORTS = [
  { value: 'EndingSoonest', label: 'Ending Soonest' },
  { value: 'NewArrivals', label: 'New Arrivals' },
  { value: 'LowestBid', label: 'Price Low' },
  { value: 'HighestBid', label: 'Price High' },
  { value: 'LowestRetail', label: 'Retail Low' },
  { value: 'HighestRetail', label: 'Retail High' },
  { value: 'MostBids', label: 'Most Bids' },
]
void LEGACY_SORTS

const CONDITIONS = [
  { value: 'New',            label: 'New' },
  { value: 'AppearsNew',     label: 'Appears New' },
  { value: 'GentlyUsed',     label: 'Gently Used' },
  { value: 'UsedGood',       label: 'Good' },
  { value: 'Used',           label: 'Used' },
  { value: 'UsedFair',       label: 'Fair' },
  { value: 'Damaged',        label: 'Damaged' },
  { value: 'EasyFix',        label: 'Easy Fix' },
  { value: 'HeavyUse',       label: 'Heavy Use' },
  { value: 'MajorFix',       label: 'Major Fix' },
  { value: 'MixedCondition', label: 'Mixed' },
]

const ENDED_TTL = 7 * 24 * 3600 * 1000  // 7 days in ms

// ─── Grid layout size configs ─────────────────────────────────────────────────
// 'small'  → thumbnail grid (more columns, smaller images)
// 'medium' → default (current behaviour)
// 'large'  → showcase grid (fewer columns, ~3× taller images)
const GRID_COLS = {
  small:  'grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 2xl:grid-cols-6 gap-3',
  medium: 'grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4',
  large:  'grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-5',
}
// Container height / img max-height per size (medium = current h-28 / 112 px; large ≈ 3×)
const IMG_H    = { small: 'h-20',      medium: 'h-28',     large: 'h-[21rem]' }
const IMG_MAXH = { small: 'max-h-20',  medium: 'max-h-28', large: 'max-h-[21rem]' }

// Tab identifiers — single source of truth to avoid stringly-typed comparisons
const TABS = /** @type {const} */ ({ LIVE: 'live', BUY_NOW: 'buy-now', ENDED: 'ended', RECENT: 'recent' })
const BROWSE_VIEWS = {
  grid: 'Filter-first Grid',
  shelf: 'Category Shelf',
  split: 'Split View',
  list: 'List View',
}

function visibleListingAnchor(scroller, removedIds) {
  const viewport = scroller.getBoundingClientRect()
  for (const card of scroller.querySelectorAll('[data-auction-id]')) {
    const id = card.dataset.auctionId
    if (removedIds?.has(id)) continue
    const rect = card.getBoundingClientRect()
    if (rect.bottom > viewport.top + 1 && rect.top < viewport.bottom) {
      return { id, distFromTop: rect.top - viewport.top }
    }
  }
  return null
}

function restoreListingAnchor(scroller, anchor, requireLive = false) {
  const card = [...scroller.querySelectorAll('[data-auction-id]')]
    .find(node => node.dataset.auctionId === anchor.id)
  if (!card || (requireLive && Date.parse(card.dataset.auctionEndsAt) <= Date.now())) {
    return false
  }
  const offset = card.getBoundingClientRect().top - scroller.getBoundingClientRect().top
  scroller.scrollTop += offset - anchor.distFromTop
  return true
}

export function auctionIdentityKeys(auction) {
  return [
    auction?.id,
    auction?.handle,
    auction?.auctionId,
    auction?.auction_id,
    auction?.auction_uuid,
    auction?.item?.id,
    auction?.item?.handle,
    auction?.url,
  ].filter((value, index, values) => value && values.indexOf(value) === index)
}

function auctionIdentity(auction) {
  return auctionIdentityKeys(auction)[0] || null
}

export function auctionMatchesKeys(auction, keys) {
  return auctionIdentityKeys(auction).some(key => keys.has(key))
}

function mappedAuctionValue(map, auction) {
  for (const key of auctionIdentityKeys(auction)) {
    const value = map.get(key)
    if (value) return value
  }
  return null
}

export function uniqueAuctions(auctions = []) {
  const seen = new Set()
  const unique = []
  for (const auction of auctions) {
    const key = auctionIdentity(auction)
    if (key) {
      if (seen.has(key)) continue
      seen.add(key)
    }
    unique.push(auction)
  }
  return unique
}

export function appendUniqueAuctions(current = [], incoming = []) {
  const seen = new Set(current.map(auctionIdentity).filter(Boolean))
  const merged = [...current]
  for (const auction of incoming) {
    const key = auctionIdentity(auction)
    if (key) {
      if (seen.has(key)) continue
      seen.add(key)
    }
    merged.push(auction)
  }
  return merged
}

export function hasMoreAuctionResults(data, page) {
  if (typeof data?.hasNextPage === 'boolean') return data.hasNextPage
  if (data && Object.hasOwn(data, 'cursor')) return Boolean(data.cursor)
  return page < (data?.totalPages || 1)
}

export function auctionSearchCursor(data) {
  return {
    cursor: data?.cursor || null,
    searchAfter: Array.isArray(data?.nextSearchAfter) ? data.nextSearchAfter : null,
    searchId: typeof data?.searchId === 'string' && data.searchId ? data.searchId : null,
  }
}

// ─── Condition color map (Feature 11) ────────────────────────────────────────
const CONDITION_COLORS = {
  New:            'bg-green-700 text-green-100',
  AppearsNew:     'bg-green-800 text-green-200',
  GentlyUsed:     'bg-blue-800 text-blue-200',
  UsedGood:       'bg-blue-900 text-blue-300',
  Used:           'bg-gray-700 text-gray-300',
  UsedFair:       'bg-yellow-800 text-yellow-200',
  Damaged:        'bg-red-900 text-red-300',
  EasyFix:        'bg-orange-900 text-orange-300',
  HeavyUse:       'bg-red-800 text-red-300',
  MajorFix:       'bg-red-700 text-red-200',
  MixedCondition: 'bg-purple-900 text-purple-300',
}

function ConditionBadge({ condition }) {
  if (!condition) return <span className="text-gray-500">—</span>
  const color = CONDITION_COLORS[condition] || 'bg-gray-700 text-gray-300'
  const cond = CONDITIONS.find(c => c.value === condition)
  const label = cond ? cond.label : condition
  return (
    <span className={`text-xs px-1.5 py-0.5 rounded font-medium ${color}`}>{label}</span>
  )
}

// ─── Bid count badge (Feature 16) ────────────────────────────────────────────
function BidCountBadge({ count }) {
  if (!count || count === 0) return null
  if (count >= 5) return <span className="text-xs px-1.5 py-0.5 rounded bg-red-900/70 text-red-300 font-medium">🔥 Hot</span>
  return <span className="text-xs px-1.5 py-0.5 rounded bg-yellow-900/70 text-yellow-300 font-medium">↑ Active</span>
}

// Supported catalog filters are sent upstream and also checked client-side.
// Sniped uses locally hydrated auction details; Watched uses my-auctions.
const QUICK_FILTERS = [
  { value: 'Sniped',             label: 'Sniped' },
  { value: 'Watched',            label: 'Watched' },
  { value: 'NoBidsYet',          label: 'No Bids Yet' },
  { value: 'ThreeDollarsOrLess', label: '$3 or Less' },
  { value: 'EndsToday',          label: 'Ends Today' },
  { value: 'EndsTomorrow',       label: 'Ends Tomorrow' },
  { value: 'Over90PercentOff',   label: '90%+ Off' },
]

const SERVER_FILTER_PRIORITY = [
  'EndsToday',
  'EndsTomorrow',
  'NoBidsYet',
  'ThreeDollarsOrLess',
  'Over90PercentOff',
]

export function serverAuctionFilter(filters = []) {
  return SERVER_FILTER_PRIORITY.find(filter => filters.includes(filter)) || null
}

export function endsOnLocalDay(auction, dayOffset, now = Date.now()) {
  const endTime = new Date(auction?.endDate).getTime()
  if (!Number.isFinite(endTime)) return false
  const start = new Date(now)
  start.setHours(0, 0, 0, 0)
  start.setDate(start.getDate() + dayOffset)
  const end = new Date(start)
  end.setDate(end.getDate() + 1)
  return endTime >= start.getTime() && endTime < end.getTime()
}

// Predicate per quick-filter value. Receives (auction, snipesMap, watchlist).
const QUICK_FILTER_FNS = {
  Sniped:             (a, sm)     => auctionMatchesKeys(a, sm),
  Watched:            (a, sm, wl) => auctionMatchesKeys(a, wl),
  NoBidsYet:          (a)         => !(a.winningBid?.amount > 0),
  ThreeDollarsOrLess: (a)         => (a.winningBid?.amount ?? 0) <= 3,
  EndsToday:          (a)         => endsOnLocalDay(a, 0),
  EndsTomorrow:       (a)         => endsOnLocalDay(a, 1),
  Over90PercentOff:   (a)         => { const r = a.item?.price ?? 0; const b = a.winningBid?.amount ?? 0; return r > 0 && (r - b) / r >= 0.9 },
}

function getItemImage(item) {
  if (!item) return null
  return item.imageUrl
    || item.thumbnailUrl
    || item.thumbnail
    || (Array.isArray(item.images) && item.images.length && (item.images[0]?.url || item.images[0]))
    || (Array.isArray(item.photos) && item.photos.length && (item.photos[0]?.url || item.photos[0]))
    || null
}

export function recentAuctionSummary(auction) {
  const item = auction?.item || {}
  return {
    id: auction?.id,
    handle: auction?.handle || item.handle,
    endDate: auction?.endDate,
    url: auction?.url,
    item: {
      title: item.title,
      price: item.price,
      condition: item.condition,
      imageUrl: getItemImage(item),
      handle: item.handle,
    },
    winningBid: auction?.winningBid ? { amount: auction.winningBid.amount } : null,
  }
}

function fmtSecs(s) {
  if (s === null || s === undefined || s < 0) return 'Ended'
  s = Math.floor(s)
  if (s >= 3600) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`
  if (s >= 60)   return `${Math.floor(s / 60)}m ${s % 60}s`
  return `${s}s`
}

function listingPrice(listing) {
  const amount = listing.offerId ? listing.price : listing.winningBid?.amount
  return typeof amount === 'number' && Number.isFinite(amount) ? `$${amount.toFixed(2)}` : '—'
}

function categoryMatches(auction, categories) {
  const item = auction.item || {}
  return categories.includes(item.parentCategoryName) || categories.includes(item.categoryName)
}

export function auctionUrl(auction) {
  return buyWanderAuctionUrl(auction)
}

function createWatchSnapshot(auction) {
  const item = auction.item || {}
  const location = auction.storeLocation || {}
  return {
    id: auction.id,
    handle: auction.handle,
    endDate: auction.endDate,
    url: auctionUrl(auction),
    bidCount: auction.bidCount,
    numberOfBids: auction.numberOfBids,
    winningBid: auction.winningBid ? { amount: auction.winningBid.amount } : null,
    storeLocation: location ? {
      id: location.id,
      name: location.name,
      city: location.city,
      state: location.state,
    } : null,
    item: {
      title: item.title,
      price: item.price,
      condition: item.condition,
      brand: item.brand,
      manufacturer: item.manufacturer,
      modelNumber: item.modelNumber,
      model: item.model,
      imageUrl: getItemImage(item),
      handle: item.handle,
      categoryName: item.categoryName,
      parentCategoryName: item.parentCategoryName,
      publicNotes: sellerNotesFor(auction),
    },
  }
}

function watchlistToAuction(entry) {
  const snapshot = entry.snapshot || {}
  const item = snapshot.item || {}
  return {
    ...snapshot,
    id: snapshot.id || entry.auction_id || entry.handle,
    handle: snapshot.handle || entry.handle,
    url: snapshot.url || entry.url,
    item: {
      ...item,
      title: item.title || entry.title || '(Untitled)',
    },
    isWatchedCache: true,
  }
}

/**
 * Parse quoted phrases from a search string.
 * e.g. '"apple watch" series 3' →
 *   { apiQuery: 'apple watch series 3', exactPhrases: ['apple watch'] }
 * Unquoted terms are sent to the API as-is for broad matching;
 * exactPhrases are then applied client-side to enforce exact phrase order.
 */
function parseSearchPhrases(raw) {
  const exactPhrases = []
  const apiQuery = raw
    .replace(/"([^"]+)"/g, (_, phrase) => {
      exactPhrases.push(phrase.trim().toLowerCase())
      return phrase  // keep words in query so API still has them
    })
    .trim()
  return { apiQuery, exactPhrases }
}

// ─── Auction Detail Modal ─────────────────────────────────────────────────────

function AuctionDetailModal({ auction, loginId, logins, defaultSnipeSec, priceCache, onClose, onSnipe, snipe, onSnipeCancel, onSnipeUpdate, watchlist, onWatchToggle }) {
  const { get } = useApi()
  const [detail, setDetail]     = useState(null)
  const [loadingDetail, setLoadingDetail] = useState(true)
  const [detailError, setDetailError]     = useState('')
  const [showSnipe, setShowSnipe] = useState(false)
  const [snipeSuccess, setSnipeSuccess] = useState('')
  const [selectedImg, setSelectedImg] = useState(0)
  const [lightboxOpen, setLightboxOpen] = useState(false)
  const overlayRef = useRef(null)

  // Snipe editing state (if a snipe exists for this auction)
  const [editingSnipe, setEditingSnipe] = useState(false)
  const [editBid, setEditBid]           = useState(snipe?.bid_amount?.toFixed(2) ?? '')
  const [editSec, setEditSec]           = useState(String(snipe?.snipe_seconds ?? ''))
  const [snipeOpBusy, setSnipeOpBusy]   = useState(false)
  const [snipeOpError, setSnipeOpError] = useState('')

  // Price comparison state: null=loading, object with results or error
  const [priceData, setPriceData] = useState(null)

  useEffect(() => {
    const id = auction.id
    if (!id) { setLoadingDetail(false); return }
    get(`/auctions/${id}?login_id=${loginId}`)
      .then(async res => {
        if (res.ok) { setDetail(await res.json()); setSelectedImg(0) }
        else setDetailError('Failed to load auction details.')
      })
      .catch(() => setDetailError('Network error loading details.'))
      .finally(() => setLoadingDetail(false))
  }, [auction.id, loginId, get])

  // Fetch price comparison, using cache if available
  useEffect(() => {
    const cached = priceCache?.current?.[auction.id]
    if (cached) { setPriceData(cached); return }

    const i = auction.item || {}
    const brand = i.brand || i.manufacturer || ''
    const model = i.modelNumber || i.model || i.sku || ''
    const title = i.title || ''
    if (!title && !brand) { setPriceData({ results: [] }); return }

    // Build query: brand+model is most specific; fall back to brand+title, then title alone
    let query
    if (brand && model) {
      query = `${brand} ${model}`
    } else if (brand) {
      query = `${brand} ${title}`
    } else {
      query = title
    }
    query = query.trim().slice(0, 200)

    setPriceData(null)
    get(`/price-compare?q=${encodeURIComponent(query)}`)
      .then(async res => {
        if (res.status === 503) { setPriceData({ error: 'no_key' }); return }
        if (!res.ok) { setPriceData({ error: 'failed' }); return }
        const data = await res.json()
        if (priceCache?.current) priceCache.current[auction.id] = data
        setPriceData(data)
      })
      .catch(() => setPriceData({ error: 'failed' }))
  }, [auction.id, get, priceCache])

  const item     = detail?.item || detail?.auction?.item || detail?.data?.item || auction.item || {}

  useEffect(() => {
    const handler = e => {
      if (lightboxOpen) {
        const imgs = getAllImgs(item)
        if (e.key === 'ArrowLeft') setSelectedImg(i => (i - 1 + imgs.length) % imgs.length)
        if (e.key === 'ArrowRight') setSelectedImg(i => (i + 1) % imgs.length)
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [lightboxOpen, item])
  const wb       = detail?.winningBid || auction.winningBid || {}
  const bidAmt   = wb.amount || 0
  const retail   = item.price || 0
  const offPct   = retail && bidAmt ? Math.round(100 * (1 - bidAmt / retail)) : null
  const loc      = (detail || auction).storeLocation || {}
  const locStr   = [loc.city, loc.state].filter(Boolean).join(', ') || loc.name || '—'
  const endDate  = (detail || auction).endDate
  const secsLeft = endDate ? (new Date(endDate) - Date.now()) / 1000 : null
  const url      = auctionUrl(detail || auction)

  const description = item.description || item.longDescription || item.details || ''

  const bids = detail?.computedBidHistory || detail?.bidHistory || detail?.bids || []
  const sortedBids = [...bids].sort((a, b) => (b.amount || 0) - (a.amount || 0))

  async function handleSnipeSubmit(payload) {
    const res = await onSnipe(payload)
    if (res) throw res
    setSnipeSuccess(`Snipe added!`)
    setTimeout(() => setSnipeSuccess(''), 4000)
    setShowSnipe(false)
  }

  return (
    <div
      ref={overlayRef}
      className="fixed inset-0 bg-black/70 flex items-end justify-center z-50 p-0 sm:items-center sm:p-4"
      onClick={e => { if (e.target === overlayRef.current) onClose() }}
    >
      <DialogPanel labelledBy="auction-detail-title" onClose={lightboxOpen ? () => setLightboxOpen(false) : onClose} className="bg-gray-900 border border-gray-700 rounded-t-xl sm:rounded-xl w-full max-w-2xl max-h-[100dvh] sm:max-h-[90vh] flex flex-col shadow-2xl">

        {/* Header */}
        <div className="flex items-start justify-between p-4 sm:p-5 border-b border-gray-800 gap-3">
          <div className="flex-1 min-w-0">
            <h2 id="auction-detail-title" className="text-base font-semibold text-white leading-snug">
              {item.title || auction.item?.title || '(Untitled)'}
            </h2>
            {(item.brand || item.manufacturer) && (
              <p className="text-xs text-gray-400 mt-0.5">
                {item.brand || item.manufacturer}
                {(item.modelNumber || item.model) ? ` · ${item.modelNumber || item.model}` : ''}
              </p>
            )}
          </div>
          <button onClick={onClose} aria-label="Close" className="text-gray-500 hover:text-white shrink-0 text-lg leading-none">✕</button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-5">

          {/* Photo gallery */}
          {(() => {
            const imgs = getAllImgs(item)
            if (imgs.length === 0) return null
            const src = imgs[selectedImg] ?? imgs[0]
            return (
              <div>
                <button
                  type="button"
                  className="bg-gray-950 rounded-lg overflow-hidden flex items-center justify-center cursor-zoom-in h-[280px] w-full"
                  onClick={() => setLightboxOpen(true)}
                  aria-label={`Enlarge image of ${item.title || 'auction item'}`}
                >
                  <img
                    key={src}
                    src={src}
                    alt={item.title || ''}
                    className="max-w-full max-h-full object-contain"
                    onError={e => { e.currentTarget.style.opacity = '0.2' }}
                  />
                </button>
                {imgs.length > 1 && (
                  <div className="flex gap-1.5 mt-2 overflow-x-auto pb-1">
                    {imgs.map((url, idx) => (
                      <button
                        key={idx}
                        onClick={() => setSelectedImg(idx)}
                        aria-label={`Show image ${idx + 1} of ${imgs.length}`}
                        aria-pressed={selectedImg === idx}
                        className={`shrink-0 w-14 h-14 rounded overflow-hidden border-2 transition-colors bg-gray-800 ${
                          selectedImg === idx ? 'border-bw-blue' : 'border-transparent hover:border-gray-600'
                        }`}
                      >
                        <img
                          src={url} alt=""
                          className="w-full h-full object-contain"
                          onError={e => { e.currentTarget.parentElement.style.display = 'none' }}
                        />
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )
          })()}

          {/* Key stats grid */}
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-sm">
            <div className="bg-gray-800 rounded p-3">
              <div className="text-xs text-gray-400 mb-0.5">Current Bid</div>
              <div className="font-mono font-semibold text-white">
                {bidAmt ? `$${bidAmt.toFixed(2)}` : '—'}
              </div>
            </div>
            <div className="bg-gray-800 rounded p-3">
              <div className="text-xs text-gray-400 mb-0.5">Retail</div>
              <div className="font-mono text-gray-300">
                {retail ? `$${retail.toFixed(2)}` : '—'}
                {offPct != null && (
                  <span className="text-bw-green ml-1 text-xs">({offPct}% off)</span>
                )}
              </div>
            </div>
            <div className="bg-gray-800 rounded p-3">
              <div className="text-xs text-gray-400 mb-0.5">Condition</div>
              <div className="text-gray-300"><ConditionBadge condition={item.condition} /></div>
            </div>
            <div className="bg-gray-800 rounded p-3">
              <div className="text-xs text-gray-400 mb-0.5">Time Left</div>
              <div className={`font-mono ${secsLeft != null && secsLeft < 300 ? 'text-bw-yellow' : 'text-gray-300'}`}>
                {secsLeft != null ? fmtSecs(secsLeft) : '—'}
              </div>
            </div>
            {endDate && (
              <div className="bg-gray-800 rounded p-3">
                <div className="text-xs text-gray-400 mb-0.5">Ends</div>
                <div className="text-gray-300 text-xs">
                  {new Date(endDate).toLocaleString(undefined, {
                    month: 'short', day: 'numeric',
                    hour: '2-digit', minute: '2-digit',
                  })}
                </div>
              </div>
            )}
            <div className="bg-gray-800 rounded p-3">
              <div className="text-xs text-gray-400 mb-0.5">Location</div>
              <div className="text-gray-300 text-xs">{locStr}</div>
            </div>
          </div>

          {/* URL */}
          {url && (
            <a href={url} target="_blank" rel="noreferrer"
              className="block text-xs text-bw-blue hover:text-bw-blue/80 underline break-all">
              {url}
            </a>
          )}

          {/* Loading / error state */}
          {loadingDetail && (
            <p className="text-gray-400 text-sm">Loading details…</p>
          )}
          {detailError && (
            <p className="text-bw-red text-sm">{detailError}</p>
          )}

          {/* Description */}
          {description && (
            <div>
              <h3 className="text-xs font-semibold text-gray-400 uppercase tracking-wide mb-1">
                Description
              </h3>
              <p className="text-sm text-gray-300 whitespace-pre-line leading-relaxed">
                {description}
              </p>
            </div>
          )}

          <SellerNotes listing={detail} fallback={auction} />

          {/* Your Snipe panel */}
          {snipe && (
            <div className="bg-bw-blue/10 border border-bw-blue/30 rounded-lg p-3">
              <div className="flex items-center justify-between mb-2">
                <h3 className="text-xs font-semibold text-bw-blue uppercase tracking-wide">⚡ Your Snipe</h3>
                {!editingSnipe && (
                  <div className="flex gap-2">
                    <button
                      onClick={() => { setEditingSnipe(true); setEditBid(snipe.bid_amount.toFixed(2)); setEditSec(String(snipe.snipe_seconds)) }}
                      className="text-xs text-gray-400 hover:text-white transition-colors"
                    >Edit</button>
                    <button
                      onClick={async () => {
                        if (!window.confirm('Cancel this snipe?')) return
                        setSnipeOpBusy(true); setSnipeOpError('')
                        try { await onSnipeCancel(snipe.id) }
                        catch (e) { setSnipeOpError(e.message || 'Failed') }
                        finally { setSnipeOpBusy(false) }
                      }}
                      disabled={snipeOpBusy}
                      className="text-xs text-bw-red hover:text-bw-red/70 transition-colors disabled:opacity-50"
                    >Cancel Snipe</button>
                  </div>
                )}
              </div>
              {!editingSnipe ? (
                <div className="flex gap-4 text-sm">
                  <div><span className="text-xs text-gray-400">Bid</span> <span className="font-semibold text-white">${snipe.bid_amount.toFixed(2)}</span></div>
                  <div><span className="text-xs text-gray-400">Timing</span> <span className="text-gray-300">{snipe.snipe_seconds}s before end</span></div>
                  <div><span className="text-xs text-gray-400">Status</span> <span className="text-gray-300 capitalize">{snipe.status}</span></div>
                </div>
              ) : (
                <form onSubmit={async e => {
                  e.preventDefault()
                  setSnipeOpBusy(true); setSnipeOpError('')
                  try {
                    await onSnipeUpdate(snipe.id, {
                      bid_amount: parseFloat(editBid),
                      snipe_seconds: parseInt(editSec, 10),
                    })
                    setEditingSnipe(false)
                  } catch (err) {
                    setSnipeOpError(err.message || 'Failed to update')
                  } finally { setSnipeOpBusy(false) }
                }} className="space-y-2">
                  <div className="flex gap-2">
                    <div className="flex-1">
                      <label htmlFor="edit-existing-snipe-bid" className="block text-xs text-gray-400 mb-1">Max Bid ($)</label>
                      <input id="edit-existing-snipe-bid" type="number" min="0.01" step="0.01" value={editBid} onChange={e => setEditBid(e.target.value)} required
                        className="w-full bg-gray-800 border border-gray-700 rounded px-2 py-1 text-sm focus:outline-none focus:ring-1 focus:ring-bw-blue" />
                    </div>
                    <div className="w-24">
                      <label htmlFor="edit-existing-snipe-seconds" className="block text-xs text-gray-400 mb-1">Seconds</label>
                      <input id="edit-existing-snipe-seconds" type="number" min="1" max="120" value={editSec} onChange={e => setEditSec(e.target.value)} required
                        className="w-full bg-gray-800 border border-gray-700 rounded px-2 py-1 text-sm focus:outline-none focus:ring-1 focus:ring-bw-blue" />
                    </div>
                  </div>
                  {snipeOpError && <p className="text-bw-red text-xs">{snipeOpError}</p>}
                  <div className="flex gap-2">
                    <button type="button" onClick={() => setEditingSnipe(false)} className="px-3 py-1 rounded bg-gray-700 hover:bg-gray-600 text-xs transition-colors">Cancel</button>
                    <button type="submit" disabled={snipeOpBusy} className="px-3 py-1 rounded bg-bw-blue hover:bg-bw-blue/80 text-xs font-medium transition-colors disabled:opacity-50">
                      {snipeOpBusy ? 'Saving…' : 'Save'}
                    </button>
                  </div>
                </form>
              )}
              {snipeOpError && !editingSnipe && <p className="text-bw-red text-xs mt-1">{snipeOpError}</p>}
            </div>
          )}

          {/* Price comparison */}
          <div>
            <div className="flex items-baseline gap-2 mb-2">
              <h3 className="text-xs font-semibold text-gray-400 uppercase tracking-wide">
                Price Comparison
              </h3>
              {priceData?.query && (
                <span className="text-xs text-gray-600 truncate">"{priceData.query}"</span>
              )}
            </div>
            {priceData === null ? (
              <p className="text-gray-500 text-sm animate-pulse">Searching Google Shopping…</p>
            ) : priceData.error === 'no_key' ? (
              <p className="text-xs text-gray-500 leading-relaxed">
                Add a free{' '}
                <a href="https://serper.dev" target="_blank" rel="noreferrer"
                  className="text-bw-blue hover:underline">serper.dev</a>{' '}
                API key via the{' '}
                <code className="bg-gray-800 px-1 rounded text-gray-300">SERPER_API_KEY</code>{' '}
                environment variable to enable live price comparison.
              </p>
            ) : priceData.error ? (
              <p className="text-gray-500 text-sm">Price comparison unavailable.</p>
            ) : priceData.results?.length === 0 ? (
              <p className="text-gray-500 text-sm">No listings found for this item.</p>
            ) : (
              <div className="space-y-1">
                {priceData.results.map((r, i) => (
                  <a
                    key={i}
                    href={r.link}
                    target="_blank"
                    rel="noreferrer"
                    className="flex items-center gap-3 px-3 py-2 rounded bg-gray-800/60 hover:bg-gray-800 transition-colors group"
                  >
                    <span className="text-xs text-gray-600 w-4 shrink-0 text-right">{i + 1}</span>
                    <span className="font-mono font-semibold text-bw-green text-sm shrink-0 w-16 text-right">
                      {r.price_str}
                    </span>
                    <span className="text-xs text-gray-300 truncate flex-1">{r.source}</span>
                    <span className="text-xs text-gray-500 group-hover:text-bw-blue transition-colors shrink-0 truncate max-w-[40%] hidden sm:block">
                      {r.title}
                    </span>
                    <span className="text-gray-600 group-hover:text-bw-blue transition-colors shrink-0 text-xs">↗</span>
                  </a>
                ))}
              </div>
            )}
          </div>

          {/* Bid history */}
          {!loadingDetail && detail && (
            <div>
              <h3 className="text-xs font-semibold text-gray-400 uppercase tracking-wide mb-2">
                Bid History {sortedBids.length > 0 && `(${sortedBids.length})`}
              </h3>
              {sortedBids.length === 0 ? (
                <p className="text-sm text-gray-500">No bids yet.</p>
              ) : (
                <div className="rounded border border-gray-800 overflow-hidden">
                  <table className="w-full text-xs font-mono">
                    <thead>
                      <tr className="text-gray-500 border-b border-gray-800 bg-gray-800/50">
                        <th className="px-3 py-1.5 text-right">Amount</th>
                        <th className="px-3 py-1.5 text-left">Bidder</th>
                        <th className="px-3 py-1.5 text-right">Time</th>
                      </tr>
                    </thead>
                    <tbody>
                      {sortedBids.map((bid, idx) => {
                        const ts = bid.placedAt || bid.createdAt
                        return (
                          <tr key={idx} className="border-b border-gray-800/50 hover:bg-gray-800/30">
                            <td className="px-3 py-1.5 text-right font-semibold text-white">
                              ${(bid.amount || 0).toFixed(2)}
                            </td>
                            <td className="px-3 py-1.5 text-gray-300">
                              @{bid.handle || '?'}
                            </td>
                            <td className="px-3 py-1.5 text-right text-gray-500">
                              {ts ? new Date(ts).toLocaleString(undefined, {
                                month: 'short', day: 'numeric',
                                hour: '2-digit', minute: '2-digit',
                              }) : '—'}
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="p-3 sm:p-4 border-t border-gray-800 flex items-center gap-3">
          {snipeSuccess && (
            <span className="text-bw-green text-xs font-medium flex-1">{snipeSuccess}</span>
          )}
          {!snipeSuccess && url && (
            <a href={url} target="_blank" rel="noreferrer"
              className="px-4 py-2 bg-gray-700 rounded text-sm hover:bg-gray-600 transition-colors whitespace-nowrap">
              Open in Browser
            </a>
          )}
          {url && watchlist && onWatchToggle && (() => {
            const handle = (detail || auction).handle || ''
            const auctionId = (detail || auction).id || ''
            const isWatched = watchlist.has(handle) || watchlist.has(auctionId)
            return (
              <button
                onClick={() => {
                  if (!isWatched) {
                    onWatchToggle(detail || auction)
                  }
                }}
                className={`px-4 py-2 rounded text-sm transition-colors ${isWatched ? 'bg-gray-700 text-bw-yellow' : 'bg-gray-700 hover:bg-gray-600 text-gray-300'}`}
              >
                {isWatched ? '★ Watching' : '☆ Watch'}
              </button>
            )
          })()}
          {(() => {
            const sl = endDate ? (new Date(endDate) - Date.now()) / 1000 : null
            const isEnded = sl !== null && sl <= 0
            if (snipe) return null  // snipe panel in body handles this
            return (
              <button
                onClick={() => !isEnded && setShowSnipe(true)}
                disabled={isEnded}
                className={`flex-1 py-2 rounded text-sm font-medium transition-colors ${
                  isEnded ? 'bg-gray-700 text-gray-500 cursor-not-allowed' : 'bg-bw-blue hover:bg-bw-blue/85'
                }`}
              >
                {isEnded ? 'Auction Ended' : 'Snipe This'}
              </button>
            )
          })()}
        </div>
      </DialogPanel>

      {showSnipe && (
        <SnipeModal
          auction={detail || auction}
          logins={logins}
          defaultSnipeSec={defaultSnipeSec}
          onClose={() => setShowSnipe(false)}
          onSubmit={handleSnipeSubmit}
        />
      )}

      {lightboxOpen && (() => {
        const imgs = getAllImgs(item)
        if (!imgs.length) return null
        const go = delta => setSelectedImg(i => (i + delta + imgs.length) % imgs.length)
        return (
          <div
            className="fixed inset-0 bg-black/90 flex items-center justify-center z-[70]"
            onClick={() => setLightboxOpen(false)}
          >
            {/* Prev */}
            {imgs.length > 1 && (
              <button
                aria-label="Previous image"
                className="absolute left-4 top-1/2 -translate-y-1/2 text-white text-3xl bg-black/40 hover:bg-black/70 rounded-full w-12 h-12 flex items-center justify-center transition-colors"
                onClick={e => { e.stopPropagation(); go(-1) }}
              >‹</button>
            )}

            {/* Main image */}
            <img
              src={imgs[selectedImg]}
              alt={item.title || ''}
              className="max-w-[90vw] max-h-[90vh] object-contain select-none"
              onClick={e => e.stopPropagation()}
              onError={e => { e.currentTarget.style.opacity = '0.2' }}
            />

            {/* Next */}
            {imgs.length > 1 && (
              <button
                aria-label="Next image"
                className="absolute right-4 top-1/2 -translate-y-1/2 text-white text-3xl bg-black/40 hover:bg-black/70 rounded-full w-12 h-12 flex items-center justify-center transition-colors"
                onClick={e => { e.stopPropagation(); go(1) }}
              >›</button>
            )}

            {/* Counter + close */}
            <div className="absolute top-4 right-4 flex items-center gap-3">
              {imgs.length > 1 && (
                <span className="text-white/60 text-sm">{selectedImg + 1} / {imgs.length}</span>
              )}
              <button
                aria-label="Close image viewer"
                className="text-white/60 hover:text-white text-xl leading-none"
                onClick={() => setLightboxOpen(false)}
              >✕</button>
            </div>
          </div>
        )
      })()}
    </div>
  )
}

// ─── Snipe Modal ──────────────────────────────────────────────────────────────

function SnipeModal({ auction, logins, defaultSnipeSec, onClose, onSubmit }) {
  const item = auction.item || {}
  const retail = item.price || 0
  // Feature 1: pre-fill with currentBid + 1
  const currentBid = (auction.winningBid?.amount ?? 0)
  const [loginId, setLoginId]           = useState(logins[0]?.id || '')
  const [bidAmount, setBidAmount]       = useState(currentBid > 0 ? (currentBid + 1).toFixed(2) : '')
  const [snipeSec, setSnipeSec]         = useState(String(defaultSnipeSec ?? 5))
  const [submitting, setSubmitting]     = useState(false)
  const [error, setError]               = useState('')
  const overlayRef = useRef(null)

  async function handleSubmit(e) {
    e.preventDefault()
    setError('')
    const bid = parseFloat(bidAmount)
    if (!bid || bid <= 0) { setError('Enter a valid bid amount.'); return }
    if (!loginId) { setError('Select a BuyWander account.'); return }
    setSubmitting(true)
    try {
      await onSubmit({
        login_id:     loginId,
        url:          auctionUrl(auction),
        bid_amount:   bid,
        snipe_seconds: parseInt(snipeSec, 10) || 5,
      })
      onClose()
    } catch (err) {
      setError(err.message || 'Failed to create snipe.')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div
      ref={overlayRef}
      className="fixed inset-0 bg-black/60 flex items-center justify-center z-[60] p-4"
      onClick={(e) => { if (e.target === overlayRef.current) onClose() }}
    >
      <DialogPanel labelledBy="snipe-modal-title" onClose={onClose} className="bg-gray-900 border border-gray-700 rounded-xl w-full max-w-md shadow-2xl">
        <div className="p-5 border-b border-gray-800">
          <h2 id="snipe-modal-title" className="text-base font-semibold text-white truncate">
            Snipe: {item.title || auction.id}
          </h2>
          <p className="text-xs text-gray-400 mt-0.5">
            Retail ${item.price?.toFixed(2) || '—'} · Condition: {item.condition || '—'}
          </p>
        </div>

        <form onSubmit={handleSubmit} className="p-5 space-y-4">
          <div>
            <label htmlFor="snipe-account" className="block text-xs text-gray-400 mb-1">BuyWander Account</label>
            <select
              id="snipe-account"
              value={loginId}
              onChange={e => setLoginId(e.target.value)}
              className="w-full bg-gray-800 border border-gray-700 rounded px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-bw-blue"
            >
              {logins.map(l => (
                <option key={l.id} value={l.id}>{l.display_name || l.bw_email}</option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="snipe-max-bid" className="block text-xs text-gray-400 mb-1">Max Bid ($)</label>
            <input
              id="snipe-max-bid"
              type="number" min="0.01" step="0.01" placeholder="e.g. 25.00"
              value={bidAmount} onChange={e => setBidAmount(e.target.value)} required
              className="w-full bg-gray-800 border border-gray-700 rounded px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-bw-blue"
            />
            {/* Feature 6: smart bid suggestion */}
            {retail > 0 && (
              <p className="text-xs text-gray-500 mt-0.5">
                Suggested:{' '}
                <button
                  type="button"
                  onClick={() => setBidAmount((retail * 0.35).toFixed(2))}
                  className="text-bw-blue hover:underline"
                >
                  ${(retail * 0.35).toFixed(2)}
                </button>
                {' '}(35% of retail)
              </p>
            )}
            {currentBid > 0 && (
              <p className="text-xs text-gray-500 mt-0.5">
                Current bid: ${currentBid.toFixed(2)} — pre-filled with ${(currentBid + 1).toFixed(2)}
              </p>
            )}
          </div>
          <div>
            <label htmlFor="snipe-seconds" className="block text-xs text-gray-400 mb-1">
              Snipe timing — bid this many seconds before auction ends
            </label>
            <input
              id="snipe-seconds"
              type="number" min="1" max="120"
              value={snipeSec} onChange={e => setSnipeSec(e.target.value)}
              className="w-full bg-gray-800 border border-gray-700 rounded px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-bw-blue"
            />
          </div>
          {error && <p role="alert" className="text-red-400 text-xs">{error}</p>}
          <div className="flex gap-3 pt-1">
            <button type="button" onClick={onClose}
              className="flex-1 py-2 rounded bg-gray-800 hover:bg-gray-700 text-sm transition-colors">
              Cancel
            </button>
            <button type="submit" disabled={submitting}
              className="flex-1 py-2 rounded bg-bw-blue hover:bg-bw-blue/85 text-sm font-medium transition-colors disabled:opacity-50">
              {submitting ? 'Adding…' : 'Add Snipe'}
            </button>
          </div>
        </form>
      </DialogPanel>
    </div>
  )
}

// ─── Bulk Snipe Modal ─────────────────────────────────────────────────────────

function BulkSnipeModal({ auctions, logins, defaultSnipeSec, onClose, onSubmit }) {
  const [loginId, setLoginId]   = useState(logins[0]?.id || '')
  const [bidAmount, setBidAmount] = useState('')
  const [snipeSec, setSnipeSec] = useState(String(defaultSnipeSec ?? 5))
  const [progress, setProgress] = useState(null) // null | { done, total, errors[] }
  const overlayRef = useRef(null)

  const done = progress && progress.done === progress.total

  async function handleSubmit(e) {
    e.preventDefault()
    const bid = parseFloat(bidAmount)
    if (!bid || bid <= 0) return
    const errors = []
    setProgress({ done: 0, total: auctions.length, errors })
    for (let i = 0; i < auctions.length; i++) {
      const a = auctions[i]
      try {
        await onSubmit({
          login_id: loginId,
          url: auctionUrl(a),
          bid_amount: bid,
          snipe_seconds: parseInt(snipeSec, 10) || 5,
        })
      } catch {
        errors.push(a.item?.title || a.id)
      }
      setProgress({ done: i + 1, total: auctions.length, errors: [...errors] })
    }
  }

  return (
    <div ref={overlayRef}
      className="fixed inset-0 bg-black/60 flex items-center justify-center z-[60] p-4"
      onClick={e => { if (e.target === overlayRef.current && !progress) onClose() }}
    >
      <DialogPanel labelledBy="bulk-snipe-title" onClose={progress ? undefined : onClose} className="bg-gray-900 border border-gray-700 rounded-xl w-full max-w-md shadow-2xl">
        <div className="p-5 border-b border-gray-800">
          <h2 id="bulk-snipe-title" className="text-base font-semibold">Bulk Snipe - {auctions.length} items</h2>
        </div>
        {!progress ? (
          <form onSubmit={handleSubmit} className="p-5 space-y-4">
            <div className="max-h-28 overflow-y-auto space-y-0.5 text-xs text-gray-400">
              {auctions.map(a => (
                <div key={a.id} className="truncate">• {a.item?.title || a.id}</div>
              ))}
            </div>
            <div>
              <label htmlFor="bulk-snipe-account" className="block text-xs text-gray-400 mb-1">Account</label>
              <select id="bulk-snipe-account" value={loginId} onChange={e => setLoginId(e.target.value)}
                className="w-full bg-gray-800 border border-gray-700 rounded px-3 py-2 text-sm">
                {logins.map(l => <option key={l.id} value={l.id}>{l.display_name || l.bw_email}</option>)}
              </select>
            </div>
            <div>
              <div id="bulk-snipe-max-bid-label" className="block text-xs text-gray-400 mb-1">Max Bid ($ - applied to all)</div>
              <input aria-labelledby="bulk-snipe-max-bid-label" id="bulk-snipe-max-bid" aria-label="Max bid applied to all selected auctions" type="number" min="0.01" step="0.01" required
                value={bidAmount} onChange={e => setBidAmount(e.target.value)}
                className="w-full bg-gray-800 border border-gray-700 rounded px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-bw-blue" />
            </div>
            <div>
              <label htmlFor="bulk-snipe-seconds" className="block text-xs text-gray-400 mb-1">Snipe seconds</label>
              <input id="bulk-snipe-seconds" type="number" min="1" max="120"
                value={snipeSec} onChange={e => setSnipeSec(e.target.value)}
                className="w-full bg-gray-800 border border-gray-700 rounded px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-bw-blue" />
            </div>
            <div className="flex gap-3 pt-1">
              <button type="button" onClick={onClose}
                className="flex-1 py-2 rounded bg-gray-800 hover:bg-gray-700 text-sm">Cancel</button>
              <button type="submit"
                className="flex-1 py-2 rounded bg-bw-blue hover:bg-bw-blue/85 text-sm font-medium">
                Add All Snipes
              </button>
            </div>
          </form>
        ) : (
          <div className="p-5 space-y-4">
            <div className="text-sm text-gray-300">
              {done
                ? `Done — ${progress.total - progress.errors.length} of ${progress.total} snipes added.`
                : `Adding snipes… ${progress.done} / ${progress.total}`}
            </div>
            {!done && (
              <div className="w-full bg-gray-800 rounded-full h-2">
                <div className="bg-bw-blue h-2 rounded-full transition-all"
                  style={{ width: `${(progress.done / progress.total) * 100}%` }} />
              </div>
            )}
            {progress.errors.length > 0 && (
              <p className="text-xs text-bw-red">Failed: {progress.errors.join(', ')}</p>
            )}
            {done && (
              <button onClick={onClose}
                className="w-full py-2 rounded bg-bw-blue hover:bg-bw-blue/85 text-sm font-medium">
                Done
              </button>
            )}
          </div>
        )}
      </DialogPanel>
    </div>
  )
}

function ListingPreview({ listing, loginId, onDetails }) {
  const { get } = useApi()
  const [detail, setDetail] = useState(null)
  const offer = Boolean(listing.offerId)
  const auctionId = listing.id
  useEffect(() => {
    if (offer || !auctionId || !loginId) return undefined
    let active = true
    get(`/auctions/${encodeURIComponent(auctionId)}?login_id=${encodeURIComponent(loginId)}`)
      .then(res => res.ok ? res.json() : null)
      .then(data => { if (data && active) setDetail(data) })
      .catch(() => {}) // The preview still has the search result.
    return () => { active = false }
  }, [auctionId, get, loginId, offer])

  const item = detail?.item || listing.item || {}
  const image = getItemImage(item) || getItemImage(listing.item)
  const url = offer ? buyWanderOfferUrl(listing.offerId) : auctionUrl(listing)
  return (
    <div className="space-y-3">
      {image && <img src={image} alt={item.title || ''} className="w-full h-40 object-contain rounded bg-gray-950" />}
      <div>
        <p className="text-xs text-gray-400">{item.parentCategoryName || item.categoryName}</p>
        <p className="text-lg font-semibold text-white break-words">{item.title || listing.item?.title || '(Untitled)'}</p>
        <div className="flex items-center gap-2 mt-1">
          <strong className="text-white tabular-nums">{listingPrice(detail || listing)}</strong>
          <span className="text-xs text-gray-400">{offer ? 'Fixed price' : detail || !listing.isWatchedCache ? 'Current bid' : 'Saved bid'}</span>
          <ConditionBadge condition={item.condition} />
        </div>
      </div>
      <SellerNotes listing={detail} fallback={listing} />
      <div className="flex gap-2 flex-wrap">
        {!offer && <button type="button" className="btn btn-primary" onClick={() => onDetails(listing)}>Open full details</button>}
        {url && <a href={url} target="_blank" rel="noreferrer" className="btn btn-secondary">View on BuyWander</a>}
      </div>
    </div>
  )
}

function SplitListings({ items, loginId, selected, onSelect, onDetails }) {
  const [previewId, setPreviewId] = useState(null)
  const preview = items.find(item => item.id === previewId) || items[0]
  const previewPanel = useRef(null)
  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] items-start">
      <aside ref={previewPanel} aria-label="Listing preview" className="card p-4 lg:sticky lg:top-0 lg:order-last min-w-0">
        <ListingPreview key={preview.id} listing={preview} loginId={loginId} onDetails={onDetails} />
      </aside>
      <ul className="space-y-2 min-w-0" aria-label="Listings">
        {items.map(listing => {
          const title = listing.item?.title || '(Untitled)'
          const image = getItemImage(listing.item)
          const previewing = listing.id === preview.id
          return (
            <li key={listing.id} data-auction-id={listing.id}
              data-auction-ends-at={listing.offerId ? listing.endsAt : listing.endDate}
              className="card flex items-center gap-2 px-2">
              {!listing.offerId && (
                <input type="checkbox" aria-label={`Select ${title}`} checked={selected.has(listing.id)}
                  onChange={() => onSelect(listing.id)} className="w-4 h-4 shrink-0 accent-bw-blue" />
              )}
              <button type="button" aria-pressed={previewing} aria-label={`Preview ${title}`}
                onClick={() => {
                  setPreviewId(listing.id)
                  if (window.matchMedia?.('(max-width: 1023px)').matches) {
                    previewPanel.current?.scrollIntoView({ block: 'nearest' })
                  }
                }}
                className={`min-w-0 flex-1 text-left flex items-center gap-3 rounded-lg px-2 py-2 my-1 ${previewing ? 'bg-bw-blue/20' : 'hover:bg-gray-800'}`}>
                {image && <img src={image} alt="" loading="lazy" className="w-10 h-10 shrink-0 object-contain rounded bg-gray-950" />}
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium text-white truncate">{title}</span>
                  <span className="text-xs text-gray-400">{listing.offerId ? 'Fixed price' : listing.isWatchedCache ? 'Saved bid' : 'Current bid'}</span>
                </span>
                <strong className="text-sm text-white tabular-nums">{listingPrice(listing)}</strong>
              </button>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function OfferCards({ offers, layout, onDetails }) {
  return (
    <div className={layout === 'list' ? 'grid gap-2' : GRID_COLS[layout]}>
      {offers.map(offer => {
        const item = offer.item || {}
        const image = getItemImage(item)
        return (
          <button key={offer.id} data-auction-id={offer.id} data-auction-ends-at={offer.endsAt}
            type="button" onClick={() => onDetails(offer)}
            className={`card card-elevated text-left overflow-hidden min-w-0 ${layout === 'list' ? 'flex items-center' : 'flex flex-col'}`}>
            {image && <img src={image} alt="" loading="lazy" className={`object-contain bg-gray-950 ${layout === 'list' ? 'w-16 h-16 shrink-0' : IMG_H[layout] + ' w-full'}`} />}
            <span className="flex flex-col gap-2 p-3 min-w-0">
              <strong className="text-sm text-white line-clamp-2">{item.title || '(Untitled)'}</strong>
              <span className="flex items-center gap-2 flex-wrap">
                <span className="text-white font-semibold tabular-nums">{listingPrice(offer)}</span>
                <span className="text-xs font-medium text-bw-green">Fixed price</span>
                <ConditionBadge condition={item.condition} />
              </span>
            </span>
          </button>
        )
      })}
    </div>
  )
}

// ─── Browse ───────────────────────────────────────────────────────────────────

export default function Browse() {
  const { user } = useAuth()
  const uid = user?.user_id || 'anon'
  const LS_LOCATIONS     = `bw_browse_locations_${uid}`
  const LS_ENDED         = `bw_ended_auctions_${uid}`
  const LS_RECENTLY      = `bw_recently_viewed_${uid}`
  const LS_VIEW          = `bw_browse_view_${uid}`
  const LS_GRID_SIZE     = `bw_browse_grid_size_${uid}`

  const { get, post, put, del } = useApi()

  // Accounts
  const [logins, setLogins]   = useState([])
  const [loginId, setLoginId] = useState('')

  // Locations
  const [locations, setLocations]             = useState([])
  const [selectedLocations, setSelectedLocs] = useState([])
  const [locsLoading, setLocsLoading]         = useState(false)

  // Filters
  const [search, setSearch]             = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [sortBy, setSortBy]             = useState('EndingSoonest')
  const [conditions, setConditions]     = useState([])
  const [categories, setCategories]     = useState([])
  const [availableCategories, setAvailableCategories] = useState([])
  const [quickFilters, setQuickFilters] = useState([])
  const [minPrice, setMinPrice]         = useState('')
  const [maxPrice, setMaxPrice]         = useState('')

  // Results
  const [{ items, query: resultsQuery }, setResults] = useState({ items: [], query: null })
  const [searchError, setSearchError] = useState('')
  const [loading, setLoading]       = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [hasMore, setHasMore]       = useState(false)
  const pageRef    = useRef(1)
  const searchCursorRef = useRef(auctionSearchCursor(null))
  const searchRequestRef = useRef(0)
  const sentinelRef  = useRef(null)
  const scrollerRef  = useRef(null)
  const priceCache = useRef({})  // auctionId → priceData, persists across modal open/close

  // Stable live list — updated with scroll preservation when items are removed
  const [liveItems, setLiveItems] = useState([])
  const scrollAnchorRef = useRef(null) // { id, distFromTop } captured before removal
  const resumeScrollRef = useRef(null)
  const resetScrollOnUpdate = useRef(false)

  // Activity disconnects layout effects before hiding Browse and reconnects
  // them when it returns, with the loaded results still mounted.
  useLayoutEffect(() => {
    const scroller = scrollerRef.current
    const saved = resumeScrollRef.current
    if (saved) {
      resumeScrollRef.current = null
      if (!saved.anchor) scroller.scrollTop = saved.scrollTop
      else if (!restoreListingAnchor(scroller, saved.anchor, true)) {
        scroller.scrollTop = 0
        resetScrollOnUpdate.current = true
      }
    }
    return () => {
      const scrollTop = scroller.scrollTop
      resumeScrollRef.current = {
        scrollTop,
        anchor: scrollTop > 0 ? visibleListingAnchor(scroller) : null,
      }
    }
  }, [])

  // Layout
  const [view, setView] = useState(() => {
    try {
      const saved = localStorage.getItem(LS_VIEW)
      if (Object.hasOwn(BROWSE_VIEWS, saved)) return saved
    } catch {}
    return 'grid'
  })
  const [gridSize, setGridSize] = useState(() => {
    try {
      const saved = localStorage.getItem(LS_GRID_SIZE)
      if (Object.hasOwn(GRID_COLS, saved)) return saved
    } catch {}
    return 'medium'
  })

  // Mobile sidebar toggle (Feature 17)
  const [sidebarOpen, setSidebarOpen] = useState(false)

  const [activeTab, setActiveTab] = useState(TABS.LIVE)
  const buyNowMode = activeTab === TABS.BUY_NOW
  const browsingCatalog = activeTab === TABS.LIVE || buyNowMode
  const catalogSort = buyNowMode && sortBy === 'MostBids' ? 'EndingSoonest' : sortBy
  const layout = view === 'list' ? 'list' : gridSize

  // Bulk selection (Feature 7)
  const [selected, setSelected]       = useState(new Set())
  const [bulkSnipeOpen, setBulkSnipeOpen] = useState(false)

  // Recently viewed (Feature 10)
  const [recentlyViewed, setRecentlyViewed] = useState(() => {
    try { return JSON.parse(localStorage.getItem(LS_RECENTLY) || '[]') } catch { return [] }
  })
  const [recentDetailItems, setRecentDetailItems] = useState([])

  // Ended-auctions cache — persisted to localStorage, pruned to 7 days
  const [endedCache, setEndedCache] = useState(() => {
    try {
      const raw = localStorage.getItem(LS_ENDED)
      if (!raw) return []
      const all = JSON.parse(raw)
      const cutoff = Date.now() - ENDED_TTL
      return all.filter(e => e.endedAt > cutoff)
    } catch { return [] }
  })

  // Ticker — forces secsLeft to recompute every second (countdown display)
  const [tick, setTick] = useState(0)
  useEffect(() => {
    const t = setInterval(() => setTick(n => n + 1), 1000)
    return () => clearInterval(t)
  }, [])

  // Slow ticker — drives ended-cache detection and live/ended split (every 10s is sufficient)
  const [slowTick, setSlowTick] = useState(0)
  useEffect(() => {
    const t = setInterval(() => setSlowTick(n => n + 1), 10_000)
    return () => clearInterval(t)
  }, [])

  // Debounce search input so API fetches don't fire on every keystroke
  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search), 350)
    return () => clearTimeout(t)
  }, [search])

  // Watchlist
  const [watchlist, setWatchlist] = useState(new Set())
  const [watchlistItems, setWatchlistItems] = useState([])
  const [watchedDetails, setWatchedDetails] = useState(null)
  const [watchedRefresh, setWatchedRefresh] = useState(0)

  // Load watchlist on mount
  useEffect(() => {
    get('/watchlist').then(async r => {
      if (r.ok) {
        const data = await r.json()
        const keys = new Set()
        for (const w of data) {
          if (w.handle) keys.add(w.handle)
          if (w.auction_id) keys.add(w.auction_id)
          if (w.snapshot?.id) keys.add(w.snapshot.id)
        }
        setWatchlist(keys)
        setWatchlistItems(data)
      }
    })
  }, [get])

  const watchedCacheItems = useMemo(() => {
    const seen = new Set()
    return watchlistItems
      .map(watchlistToAuction)
      .filter(a => {
        const key = a.id || a.handle
        if (!key || seen.has(key)) return false
        seen.add(key)
        return true
      })
  }, [watchlistItems])

  const watchedMode = !buyNowMode && quickFilters.includes('Watched')
  const snipedMode = !buyNowMode && quickFilters.includes('Sniped')

  // Snipes
  const [snipes, setSnipes] = useState([])
  const [snipedAuctionItems, setSnipedAuctionItems] = useState([])
  const snipesMap = useMemo(() => {
    const m = new Map()
    for (const s of snipes) {
      if (s.auction_uuid) m.set(s.auction_uuid, s)
      if (s.handle) m.set(s.handle, s)
      if (s.url) m.set(s.url, s)
    }
    return m
  }, [snipes])
  const snipedAuctionIds = useMemo(() => (
    [...new Set(snipes.map(s => s.auction_uuid || s.handle).filter(Boolean))]
  ), [snipes])
  const snipedAuctionIdsKey = snipedAuctionIds.join(',')

  useEffect(() => {
    if (!loginId || !snipedAuctionIds.length) {
      setSnipedAuctionItems([])
      return undefined
    }
    let cancelled = false
    Promise.all(snipedAuctionIds.map(async auctionId => {
      const response = await get(`/auctions/${encodeURIComponent(auctionId)}?login_id=${encodeURIComponent(loginId)}`)
      return response.ok ? response.json() : null
    })).then(results => {
      if (!cancelled) setSnipedAuctionItems(uniqueAuctions(results.filter(Boolean)))
    })
    return () => { cancelled = true }
  }, [get, loginId, snipedAuctionIdsKey])

  const recentIdsMissingImages = useMemo(() => {
    const hydratedKeys = new Set(recentDetailItems.flatMap(auctionIdentityKeys))
    return recentlyViewed
      .filter(auction => !getItemImage(auction.item) && !auctionMatchesKeys(auction, hydratedKeys))
      .map(auctionIdentity)
      .filter(Boolean)
  }, [recentDetailItems, recentlyViewed])
  const recentIdsMissingImagesKey = recentIdsMissingImages.join(',')

  useEffect(() => {
    if (activeTab !== TABS.RECENT || !loginId || !recentIdsMissingImages.length) {
      return undefined
    }
    let cancelled = false
    let nextIndex = 0
    const hydrated = []
    async function worker() {
      while (!cancelled && nextIndex < recentIdsMissingImages.length) {
        const auctionId = recentIdsMissingImages[nextIndex++]
        try {
          const response = await get(`/auctions/${encodeURIComponent(auctionId)}?login_id=${encodeURIComponent(loginId)}`)
          if (response.ok) hydrated.push(await response.json())
        } catch {
          // Keep the saved summary when an old auction can no longer be fetched.
        }
      }
    }
    const workerCount = Math.min(4, recentIdsMissingImages.length)
    Promise.all(Array.from({ length: workerCount }, () => worker())).then(() => {
      if (!cancelled) setRecentDetailItems(uniqueAuctions(hydrated))
    })
    return () => { cancelled = true }
  }, [activeTab, get, loginId, recentIdsMissingImagesKey])

  // Feature 3: Live WebSocket snipe status updates
  const handleWS = useCallback((msg) => {
    if (msg.type === 'snipe.status_changed') {
      setSnipes(prev => prev.map(s => s.id === msg.data.snipe_id ? { ...s, ...msg.data } : s))
    }
  }, [])
  useWebSocket(handleWS)

  // Feature 7: Bulk selection helpers
  const toggleSelect = useCallback((id) => {
    setSelected(prev => {
      const n = new Set(prev)
      n.has(id) ? n.delete(id) : n.add(id)
      return n
    })
  }, [])

  // Feature 10: Record a recently viewed auction (stores lightweight summary)
  const recordView = useCallback((auction) => {
    const summary = recentAuctionSummary(auction)
    setRecentlyViewed(prev => {
      const filtered = prev.filter(a => a.id !== summary.id)
      const next = [summary, ...filtered].slice(0, 50)
      try { localStorage.setItem(LS_RECENTLY, JSON.stringify(next)) } catch {}
      return next
    })
  }, [])

  const recentDisplayItems = useMemo(() => {
    const cache = new Map()
    for (const auction of [...items, ...watchedCacheItems, ...snipedAuctionItems, ...recentDetailItems]) {
      for (const key of auctionIdentityKeys(auction)) cache.set(key, auction)
    }
    return recentlyViewed.map(recent => {
      const source = auctionIdentityKeys(recent).map(key => cache.get(key)).find(Boolean)
      if (!source) return recent
      return {
        ...source,
        ...recent,
        item: {
          ...(source.item || {}),
          ...(recent.item || {}),
          imageUrl: getItemImage(recent.item) || getItemImage(source.item),
        },
      }
    })
  }, [items, recentlyViewed, recentDetailItems, snipedAuctionItems, watchedCacheItems])

  function reloadSnipes(lid = loginId) {
    if (!lid) return
    get(`/snipes?login_id=${lid}`).then(async res => {
      if (res.ok) setSnipes(await res.json())
    })
  }

  // Modals
  const [detailTarget, setDetailTarget] = useState(null)   // auction detail modal
  const [snipeTarget, setSnipeTarget]   = useState(null)   // snipe modal (from card button)

  // Deep-link: ?open={auctionId}&login_id={loginId} — navigate here from Dashboard
  const [searchParams, setSearchParams] = useSearchParams()
  const initialLinkedLogin = useRef(searchParams.has('open') ? searchParams.get('login_id') : null)
  useEffect(() => {
    const openId = searchParams.get('open')
    if (!openId || !loginId) return

    // If a login_id was provided, use it so the modal can fetch details
    const paramLoginId = searchParams.get('login_id')
    if (paramLoginId !== loginId && logins.some(l => l.id === paramLoginId && l.is_active !== false)) {
      setLoginId(paramLoginId)
      return
    }

    // Prefer cached data (instant); fall back to a stub so the modal fetches via API
    const fromLive = liveItems.find(a => !a.offerId && a.id === openId)
    if (fromLive) { setDetailTarget(fromLive); setSearchParams({}, { replace: true }); return }
    const fromWatched = watchedCacheItems.find(a => a.id === openId || a.handle === openId)
    if (fromWatched) { setDetailTarget(fromWatched); setSearchParams({}, { replace: true }); return }
    const fromEnded = endedCache.find(e => e.auction?.id === openId)
    if (fromEnded) { setDetailTarget(fromEnded.auction); setSearchParams({}, { replace: true }); return }

    // Not in any cache yet — open modal with stub; AuctionDetailModal fetches full details
    setDetailTarget({ id: openId })
    setSearchParams({}, { replace: true })
  }, [searchParams, loginId, logins])
  const [defaultSec, setDefaultSec]     = useState(5)
  const [snipeSuccess, setSnipeSuccess] = useState('')
  const [defaultLocationId, setDefaultLocationId] = useState('')

  // ── Bootstrap: load accounts + settings ───────────────────────────────────
  useEffect(() => {
    get('/logins').then(async res => {
      if (!res.ok) return
      const data = await res.json()
      setLogins(data)
      if (data.length) {
        const initialLogin = data.find(l => l.id === initialLinkedLogin.current && l.is_active !== false)
          || data.find(l => l.is_active !== false)
          || data[0]
        setLoginId(current =>
          data.some(l => l.id === current && l.is_active !== false) ? current : initialLogin.id
        )
      }
    })
    get('/settings').then(async res => {
      if (!res.ok) return
      const cfg = await res.json()
      setDefaultSec(cfg?.defaults?.snipe_seconds ?? 5)
      setDefaultLocationId(cfg?.defaults?.default_location_id || '')
    })
  }, [get])

  useEffect(() => { reloadSnipes() }, [loginId, get])

  // ── Load locations when login changes (no defaultLocationId dep to avoid double-fetch) ──
  const defaultLocationIdRef = useRef(defaultLocationId)
  useEffect(() => { defaultLocationIdRef.current = defaultLocationId }, [defaultLocationId])

  // Tracks whether we've already applied the default location once — never apply again after that
  const defaultLocAppliedRef = useRef(false)
  const locationsLoginRef = useRef('')

  useEffect(() => {
    if (!loginId || locationsLoginRef.current === loginId) return
    setLocsLoading(true)
    get(`/auctions/locations/list?login_id=${loginId}`)
      .then(async res => {
        if (!res.ok) return
        const data = await res.json()
        const locs = Array.isArray(data) ? data : data.locations || []
        locationsLoginRef.current = loginId
        setLocations(locs)
        try {
          const saved = localStorage.getItem(LS_LOCATIONS)
          if (saved) {
            const ids = JSON.parse(saved)
            const valid = ids.filter(id => locs.some(l => l.id === id))
            setSelectedLocs(valid)
            defaultLocAppliedRef.current = true
            return
          }
        } catch {}
        // No saved selection — use default location (read via ref to avoid stale dep)
        const defId = defaultLocationIdRef.current
        if (defId && locs.some(l => l.id === defId)) {
          setSelectedLocs([defId])
          defaultLocAppliedRef.current = true
        }
      })
      .finally(() => setLocsLoading(false))
  }, [loginId, get])

  // Apply default location once settings arrive IF locations are loaded but default hasn't been applied yet
  useEffect(() => {
    if (!defaultLocationId || defaultLocAppliedRef.current || locations.length === 0) return
    if (locations.some(l => l.id === defaultLocationId)) {
      setSelectedLocs([defaultLocationId])
      defaultLocAppliedRef.current = true
    }
  }, [defaultLocationId, locations])

  // ── Detect newly-ended auctions each tick; add to ended cache ─────────────
  useEffect(() => {
    if (!items.length) return
    const now = Date.now()
    const cutoff = now - ENDED_TTL
    const newlyEnded = items.filter(a => !a.offerId && a.endDate && new Date(a.endDate).getTime() <= now)
    if (!newlyEnded.length) return
    setEndedCache(prev => {
      const existingIds = new Set(prev.map(e => e.auction.id))
      const toAdd = newlyEnded
        .filter(a => !existingIds.has(a.id))
        .map(a => ({ auction: a, endedAt: new Date(a.endDate).getTime() }))
      if (!toAdd.length) return prev  // same ref → no re-render
      const next = [...prev.filter(e => e.endedAt > cutoff), ...toAdd]
      try { localStorage.setItem(LS_ENDED, JSON.stringify(next)) } catch {}
      return next
    })
  }, [slowTick, items])

  // ── Parse quoted phrases from search input ────────────────────────────────
  const { apiQuery, exactPhrases } = useMemo(() => parseSearchPhrases(debouncedSearch), [debouncedSearch])
  const upstreamAuctionFilter = useMemo(() => serverAuctionFilter(quickFilters), [quickFilters])

  // ── Build search body from current filters ────────────────────────────────
  const buildBody = useCallback((pg, cursor = {}) => ({
    login_id:           loginId,
    page:               pg,
    search_after:       cursor.searchAfter || null,
    search_id:          cursor.searchId || null,
    cursor:             cursor.cursor || null,
    sort_by:            catalogSort,
    search:             apiQuery,  // quotes stripped; phrase filtering is client-side
    conditions,
    categories,
    auction_filter:     buyNowMode ? null : upstreamAuctionFilter,
    watching:           watchedMode,
    buy_now:            buyNowMode,
    store_location_ids: selectedLocations,
    min_retail_price:   minPrice ? parseFloat(minPrice) : null,
    max_retail_price:   maxPrice ? parseFloat(maxPrice) : null,
  }), [loginId, catalogSort, apiQuery, conditions, categories, upstreamAuctionFilter, watchedMode, buyNowMode, selectedLocations, minPrice, maxPrice])

  const query = useMemo(() => JSON.stringify(buildBody(1)), [buildBody])

  // Apply quick filters + exact phrase filter client-side
  const filteredItems = useMemo(() => {
    let result = resultsQuery === query ? items.filter(a => Boolean(a.offerId) === buyNowMode) : []
    const effectiveWatchlist = new Set(watchlist)
    if (watchedMode) {
      for (const auction of result) {
        for (const key of auctionIdentityKeys(auction)) effectiveWatchlist.add(key)
      }
      const details = watchedDetails?.loginId === loginId ? watchedDetails.byKey : null
      const refresh = a => details ? mappedAuctionValue(details, a) || a : a
      const saved = watchedCacheItems.map(refresh).filter(a => !categories.length || categoryMatches(a, categories))
      for (const auction of saved) {
        for (const key of auctionIdentityKeys(auction)) effectiveWatchlist.add(key)
      }
      result = appendUniqueAuctions(uniqueAuctions(result.map(refresh)), saved)
    }
    if (snipedMode) {
      result = appendUniqueAuctions(result, snipedAuctionItems.filter(a => !categories.length || categoryMatches(a, categories)))
    }
    // Enforce quoted phrases: title must contain each phrase as a substring
    if (exactPhrases.length) {
      result = result.filter(a => {
        const text = (a.item?.title || '').toLowerCase()
        return exactPhrases.every(p => text.includes(p))
      })
    }
    if (conditions.length) {
      result = result.filter(a => conditions.includes(a.item?.condition))
    }
    if (selectedLocations.length) {
      result = result.filter(a => selectedLocations.includes(a.storeLocation?.id || a.storeLocationId))
    }
    if (minPrice) {
      const min = parseFloat(minPrice)
      result = result.filter(a => (a.item?.price ?? 0) >= min)
    }
    if (maxPrice) {
      const max = parseFloat(maxPrice)
      result = result.filter(a => (a.item?.price ?? 0) <= max)
    }
    if (buyNowMode || !quickFilters.length) return result
    return result.filter(a =>
      quickFilters.every(f => {
        const fn = QUICK_FILTER_FNS[f]
        return fn ? fn(a, snipesMap, effectiveWatchlist) : true
      })
    )
  }, [items, resultsQuery, query, buyNowMode, watchedMode, watchlist, watchedCacheItems, watchedDetails, loginId, snipedMode, snipedAuctionItems, quickFilters, snipesMap, exactPhrases, conditions, categories, selectedLocations, minPrice, maxPrice])

  // ── Maintain stable live list with scroll preservation on item removal ────
  useEffect(() => {
    const now = Date.now()
    const preservePosition = !resetScrollOnUpdate.current
    resetScrollOnUpdate.current = false
    const newLive = filteredItems.filter(a => {
      const end = a.offerId ? a.endsAt : a.endDate
      return !end || new Date(end).getTime() > now
    })

    setLiveItems(prev => {
      // Detect removed items
      const prevIds = new Set(prev.map(a => a.id))
      const nextIds = new Set(newLive.map(a => a.id))
      const removedIds = new Set([...prevIds].filter(id => !nextIds.has(id)))

      if (preservePosition && removedIds.size > 0 && scrollerRef.current) {
        scrollAnchorRef.current = visibleListingAnchor(scrollerRef.current, removedIds)
      }

      return newLive
    })
  }, [filteredItems, slowTick])

  // After render: restore scroll so anchor item is at the same position
  useLayoutEffect(() => {
    if (!scrollAnchorRef.current || !scrollerRef.current) return
    const anchor = scrollAnchorRef.current
    scrollAnchorRef.current = null
    restoreListingAnchor(scrollerRef.current, anchor)
  }, [liveItems])

  // ── Fetch page 1, replace items (triggered by filter changes) ─────────────
  const fetchAuctions = useCallback(async () => {
    if (!loginId) return
    const request = ++searchRequestRef.current
    pageRef.current = 1
    searchCursorRef.current = auctionSearchCursor(null)
    setLoading(true)
    setLoadingMore(false)
    setHasMore(false)
    setSearchError('')
    try {
      const res = await post('/auctions/search', buildBody(1))
      if (!res.ok) {
        const error = await res.json().catch(() => ({}))
        throw new Error(fmtApiError(error, 'Failed to load auctions. Please try again.'))
      }
      const data = await res.json()
      if (request !== searchRequestRef.current) return
      setResults({ items: uniqueAuctions(data.items || []), query })
      if (Array.isArray(data.categories) && data.categories.length) {
        setAvailableCategories(prev => [...new Set([...prev, ...data.categories])].sort((a, b) => a.localeCompare(b)))
      }
      searchCursorRef.current = auctionSearchCursor(data)
      setHasMore(hasMoreAuctionResults(data, 1))
    } catch (error) {
      if (request === searchRequestRef.current) setSearchError(error.message || 'Failed to load auctions.')
    } finally {
      if (request === searchRequestRef.current) {
        setLoading(false)
        if (watchedMode) setWatchedRefresh(n => n + 1)
      }
    }
  }, [loginId, watchedMode, buildBody, post, query])

  useEffect(() => {
    if (resultsQuery !== query) fetchAuctions()
  }, [fetchAuctions, query, resultsQuery])

  // Local watches are snapshots, not BuyWander watches. Refresh their live data
  // independently so one unavailable auction does not block the watched list.
  useEffect(() => {
    setWatchedDetails(null)
    if (!watchedMode || !loginId || loading || activeTab !== TABS.LIVE) return undefined

    const controller = new AbortController()
    let nextIndex = 0
    const byKey = new Map()
    async function worker() {
      while (!controller.signal.aborted && nextIndex < watchedCacheItems.length) {
        const saved = watchedCacheItems[nextIndex++]
        const auctionId = auctionIdentity(saved)
        if (!auctionId) continue
        try {
          const response = await get(`/auctions/${encodeURIComponent(auctionId)}?login_id=${encodeURIComponent(loginId)}`, { signal: controller.signal })
          if (!response.ok) continue
          const detail = await response.json()
          if (controller.signal.aborted) return
          const auction = {
            ...saved,
            ...detail,
            item: { ...saved.item, ...detail.item },
            isWatchedCache: false,
          }
          for (const key of [...auctionIdentityKeys(saved), ...auctionIdentityKeys(auction)]) {
            byKey.set(key, auction)
          }
          setWatchedDetails({ loginId, byKey: new Map(byKey) })
        } catch {
          // Keep the saved snapshot visibly marked as cached on fetch failure.
        }
      }
    }
    const workerCount = Math.min(4, watchedCacheItems.length)
    Promise.all(Array.from({ length: workerCount }, () => worker()))
    return () => controller.abort()
  }, [activeTab, get, loginId, loading, watchedMode, watchedCacheItems, watchedRefresh])

  // ── Load next page, append items (triggered by scroll sentinel) ───────────
  const loadMore = useCallback(async () => {
    if (!browsingCatalog || resultsQuery !== query || !hasMore || loading || loadingMore) return
    const nextPage = pageRef.current + 1
    const cursor = searchCursorRef.current
    const request = searchRequestRef.current
    setLoadingMore(true)
    setSearchError('')
    try {
      const res = await post('/auctions/search', buildBody(nextPage, cursor))
      if (!res.ok) {
        const error = await res.json().catch(() => ({}))
        throw new Error(fmtApiError(error, 'Failed to load more auctions. Please try again.'))
      }
      const data = await res.json()
      if (request !== searchRequestRef.current) return
      setResults(prev => ({ ...prev, items: appendUniqueAuctions(prev.items, data.items || []) }))
      pageRef.current = nextPage
      searchCursorRef.current = auctionSearchCursor(data)
      setHasMore(hasMoreAuctionResults(data, nextPage))
    } catch (error) {
      if (request === searchRequestRef.current) setSearchError(error.message || 'Failed to load more auctions.')
    } finally {
      if (request === searchRequestRef.current) setLoadingMore(false)
    }
  }, [browsingCatalog, resultsQuery, query, hasMore, loading, loadingMore, buildBody, post])

  // ── IntersectionObserver on sentinel div ──────────────────────────────────
  const loadMoreRef = useRef(loadMore)
  useEffect(() => { loadMoreRef.current = loadMore }, [loadMore])

  useEffect(() => {
    const el = sentinelRef.current
    if (!el) return
    const observer = new IntersectionObserver(
      entries => { if (entries[0].isIntersecting) loadMoreRef.current() },
      { root: scrollerRef.current, rootMargin: '200px' }
    )
    observer.observe(el)
    return () => observer.disconnect()
  }, []) // observer created once; loadMoreRef always holds the latest callback

  // ── Auto-continue loading when filtered results don't fill the viewport ──
  // After each page finishes, if the sentinel is still visible (items are sparse
  // after client-side filtering), immediately queue another page load.
  // Capped at 10 consecutive auto-loads to prevent fetching the entire catalog.
  const autoLoadCountRef = useRef(0)
  // Feature 12: track cap state so render can show "Load more" button
  const [capReached, setCapReached] = useState(false)

  // Reset counter on any filter/sort change (user intentional action)
  useEffect(() => {
    autoLoadCountRef.current = 0
    if (capReached) setCapReached(false)
  }, [quickFilters, conditions, categories, buyNowMode, sortBy, search, selectedLocations])

  useEffect(() => {
    if (!browsingCatalog || !hasMore || loading || loadingMore) return
    if (autoLoadCountRef.current >= 10) {
      setCapReached(true)
      return // cap consecutive auto-loads
    }
    const sentinel = sentinelRef.current
    const scroller = scrollerRef.current
    if (!sentinel || !scroller) return
    const sr = sentinel.getBoundingClientRect()
    const cr = scroller.getBoundingClientRect()
    if (sr.top <= cr.bottom + 200) {
      autoLoadCountRef.current += 1
      loadMoreRef.current()
    }
  }, [browsingCatalog, watchedMode, filteredItems.length, hasMore, loading, loadingMore])

  // ── Helpers ────────────────────────────────────────────────────────────────
  function toggleCondition(cond) {
    setConditions(prev =>
      prev.includes(cond) ? prev.filter(c => c !== cond) : [...prev, cond]
    )
  }

  function toggleCategory(category) {
    setCategories(prev => prev.includes(category) ? prev.filter(c => c !== category) : [...prev, category])
  }

  function selectView(next) {
    setView(next)
    try { localStorage.setItem(LS_VIEW, next) } catch {}
  }

  function selectGridSize(next) {
    setGridSize(next)
    try { localStorage.setItem(LS_GRID_SIZE, next) } catch {}
  }

  function openListing(listing) {
    setDetailTarget(listing)
    if (!listing.offerId) recordView(listing)
  }

  function toggleQuickFilter(val) {
    setQuickFilters(prev =>
      prev.includes(val) ? prev.filter(f => f !== val) : [...prev, val]
    )
  }

  function toggleLocation(id) {
    setSelectedLocs(prev => {
      const next = prev.includes(id) ? prev.filter(l => l !== id) : [...prev, id]
      localStorage.setItem(LS_LOCATIONS, JSON.stringify(next))
      return next
    })
  }

  function handleSearch(e) {
    e.preventDefault()
    if (browsingCatalog) fetchAuctions()
    // on ended tab the search state is already used to filter endedCache in render
  }

  async function handleSnipeSubmit(payload) {
    const res = await post('/snipes', payload)
    if (!res.ok) {
      const err = await res.json().catch(() => ({}))
      throw new Error(err.detail || 'Failed to create snipe')
    }
    const label = snipeTarget?.item?.title || detailTarget?.item?.title || snipeTarget?.id || ''
    setSnipeSuccess(`Snipe added${label ? `: ${label}` : ''}`)
    setTimeout(() => setSnipeSuccess(''), 5000)
    reloadSnipes()
  }

  const handleWatchToggle = useCallback(async (auction) => {
    const snapshot = createWatchSnapshot(auction)
    const handle = snapshot.handle || auction.handle
    const auctionId = snapshot.id || auction.id
    const url = snapshot.url || auctionUrl(auction)
    const title = snapshot.item?.title || auction.item?.title || ''
    const res = await post('/watchlist', {
      login_id: loginId || null,
      url,
      title,
      auction_id: auctionId || null,
      snapshot,
    })
    if (res.ok) {
      const saved = await res.json()
      setWatchlist(prev => {
        const next = new Set(prev)
        if (handle) next.add(handle)
        if (auctionId) next.add(auctionId)
        if (saved.handle) next.add(saved.handle)
        if (saved.auction_id) next.add(saved.auction_id)
        if (saved.snapshot?.id) next.add(saved.snapshot.id)
        return next
      })
      setWatchlistItems(prev => {
        const key = saved.id
        const filtered = prev.filter(w => w.id !== key && w.handle !== saved.handle && w.auction_id !== saved.auction_id)
        return [saved, ...filtered]
      })
    }
  }, [loginId, post])

  const catalogItems = liveItems.filter(item => Boolean(item.offerId) === buyNowMode)
  const shelfVisible = browsingCatalog && view === 'shelf'

  // ── Render ─────────────────────────────────────────────────────────────────
  return (
    <div className="flex h-full">

      {/* Mobile backdrop (Feature 17) */}
      {sidebarOpen && (
        <div className="fixed inset-0 bg-black/50 z-20 md:hidden" onClick={() => setSidebarOpen(false)} />
      )}

      {/* ── Sidebar filters ─────────────────────────────────────────────── */}
      <aside className={`w-60 shrink-0 bg-gray-900 border-r border-gray-800 p-4 overflow-y-auto flex flex-col gap-5 md:static md:translate-x-0 md:z-auto fixed inset-y-0 left-0 z-30 transition-transform duration-200 ${sidebarOpen ? 'translate-x-0' : '-translate-x-full'}`}>

        {/* Account selector */}
        <div>
          <label htmlFor="browse-filter-account" className="block text-xs text-gray-400 mb-1.5 uppercase tracking-wide">Account</label>
          <select
            id="browse-filter-account"
            value={loginId}
            onChange={e => setLoginId(e.target.value)}
            className="w-full bg-gray-800 border border-gray-700 rounded px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-bw-blue"
          >
            {logins.map(l => (
              <option key={l.id} value={l.id}>{l.display_name || l.bw_email}</option>
            ))}
          </select>
        </div>

        {!buyNowMode && <div>
          <div className="block text-xs text-gray-400 mb-1.5 uppercase tracking-wide">Quick Filters</div>
          <div className="flex flex-col gap-1">
            {QUICK_FILTERS.map(({ value, label }) => (
              <button
                key={value}
                onClick={() => toggleQuickFilter(value)}
                aria-pressed={quickFilters.includes(value)}
                className={`text-left px-2.5 py-1.5 rounded text-xs font-medium transition-colors ${
                  quickFilters.includes(value)
                    ? 'bg-bw-blue text-white'
                    : 'bg-gray-800 text-gray-300 hover:bg-gray-700'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>}

        {!shelfVisible && browsingCatalog && (
          <fieldset className="min-w-0">
            <legend className="text-xs text-gray-400 mb-1.5 uppercase tracking-wide">Categories</legend>
            <div className="flex flex-col gap-1 max-h-48 overflow-y-auto">
              {availableCategories.map(category => (
                <label key={category} className="flex items-start gap-2 text-xs text-gray-300">
                  <input type="checkbox" className="accent-bw-blue shrink-0" checked={categories.includes(category)}
                    onChange={() => toggleCategory(category)} />
                  {category}
                </label>
              ))}
              {!availableCategories.length && <p className="text-xs text-gray-400">No categories available.</p>}
            </div>
          </fieldset>
        )}

        {/* Condition */}
        <div>
          <div className="block text-xs text-gray-400 mb-1.5 uppercase tracking-wide">Condition</div>
          <div className="flex flex-col gap-1">
            {CONDITIONS.map(({ value, label }) => (
              <label key={value} className="flex items-center gap-2 text-sm cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={conditions.includes(value)}
                  onChange={() => toggleCondition(value)}
                  className="accent-bw-blue"
                />
                <span className="text-gray-300">{label}</span>
              </label>
            ))}
          </div>
        </div>

        {/* Price range */}
        <div>
          <div className="block text-xs text-gray-400 mb-1.5 uppercase tracking-wide" id="browse-price-range-label">Retail Price ($)</div>
          <div className="flex gap-1.5 items-center">
            <input
              type="number" min="0" placeholder="Min"
              aria-label="Minimum retail price"
              value={minPrice}
              onChange={e => setMinPrice(e.target.value)}
              className="w-full bg-gray-800 border border-gray-700 rounded px-2 py-1.5 text-xs focus:outline-none focus:ring-1 focus:ring-bw-blue"
            />
            <span className="text-gray-500 text-xs">–</span>
            <input
              type="number" min="0" placeholder="Max"
              aria-label="Maximum retail price"
              value={maxPrice}
              onChange={e => setMaxPrice(e.target.value)}
              className="w-full bg-gray-800 border border-gray-700 rounded px-2 py-1.5 text-xs focus:outline-none focus:ring-1 focus:ring-bw-blue"
            />
          </div>
        </div>

        {/* Location */}
        <div>
          <label className="block text-xs text-gray-400 mb-1.5 uppercase tracking-wide">
            Location {locsLoading && <span className="text-gray-500">(loading…)</span>}
          </label>
          {locations.length === 0 && !locsLoading ? (
            <p className="text-xs text-gray-600">No locations available.</p>
          ) : (
            <div className="flex flex-col gap-1 max-h-48 overflow-y-auto pr-1">
              {locations.map(loc => (
                <label key={loc.id} className="flex items-center gap-2 text-xs cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={selectedLocations.includes(loc.id)}
                    onChange={() => toggleLocation(loc.id)}
                    className="accent-bw-blue"
                  />
                  <span className="text-gray-300 truncate">{loc.name}</span>
                </label>
              ))}
            </div>
          )}
        </div>

        {/* Clear all */}
        {(conditions.length > 0 || categories.length > 0 || quickFilters.length > 0 || selectedLocations.length > 0 || minPrice || maxPrice) && (
          <button
            onClick={() => {
              setConditions([])
              setCategories([])
              setQuickFilters([])
              setSelectedLocs([])
              setMinPrice('')
              setMaxPrice('')
            }}
            className="text-xs text-gray-500 hover:text-bw-red transition-colors text-left"
          >
            ✕ Clear all filters
          </button>
        )}

        {/* Mobile close button (Feature 17) */}
        <button
          onClick={() => setSidebarOpen(false)}
          className="md:hidden mt-auto text-xs text-gray-500 hover:text-white transition-colors text-left py-2"
        >✕ Close filters</button>
      </aside>

      {/* ── Main content ────────────────────────────────────────────────── */}
      <div className="flex-1 flex flex-col overflow-hidden">

        {/* Top bar: sort + search + layout toggle */}
        <div className="flex items-center gap-3 px-5 py-3 border-b border-gray-800 bg-gray-950 flex-wrap">
          {/* Mobile sidebar toggle (Feature 17) */}
          <button
            className="md:hidden p-1.5 rounded bg-gray-800 text-gray-400 hover:text-white transition-colors shrink-0"
            onClick={() => setSidebarOpen(s => !s)}
            title="Toggle filters"
            aria-label="Toggle filters"
            aria-expanded={sidebarOpen}
          >☰</button>
          <label htmlFor="browse-sort" className="sr-only">Sort auctions</label>
          <select
            id="browse-sort"
            value={catalogSort}
            onChange={e => setSortBy(e.target.value)}
            className="bg-gray-800 border border-gray-700 rounded px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-bw-blue"
          >
            {SORTS.filter(s => !buyNowMode || s.value !== 'MostBids').map(s => <option key={s.value} value={s.value}>{s.label}</option>)}
          </select>
          <form onSubmit={handleSearch} className="flex gap-2 flex-1">
            <div className="relative flex-1 min-w-0">
              <input
                type="text" placeholder={buyNowMode ? 'Search Buy It Now offers…' : 'Search auctions… (use "quotes" for exact phrase)'}
                aria-label={buyNowMode ? 'Search Buy It Now offers' : 'Search auctions'}
                value={search} onChange={e => setSearch(e.target.value)}
                className="w-full bg-gray-800 border border-gray-700 rounded px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-bw-blue"
              />
              {exactPhrases.length > 0 && (
                <span className="absolute right-2 top-1/2 -translate-y-1/2 text-xs bg-bw-blue/20 text-bw-blue px-1.5 py-0.5 rounded pointer-events-none">
                  phrase
                </span>
              )}
            </div>
            <button type="submit"
              className="px-3 py-1.5 bg-bw-blue rounded text-sm hover:bg-bw-blue/85 transition-colors">
              Search
            </button>
          </form>
          {snipeSuccess && (
            <span role="status" aria-live="polite" className="text-bw-green text-xs font-medium">{snipeSuccess}</span>
          )}
          {browsingCatalog && (
            <select aria-label="Browse view" value={view} onChange={e => selectView(e.target.value)}
              className="bg-gray-800 border border-gray-700 rounded px-3 py-1.5 text-sm">
              {Object.entries(BROWSE_VIEWS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          )}
          {(view === 'grid' || view === 'shelf') && (
            <select aria-label="Grid size" value={gridSize} onChange={e => selectGridSize(e.target.value)}
              className="bg-gray-800 border border-gray-700 rounded px-2 py-1.5 text-sm">
              <option value="small">Small</option>
              <option value="medium">Medium</option>
              <option value="large">Large</option>
            </select>
          )}
          {/* Refresh */}
          <button
            onClick={() => fetchAuctions()}
            disabled={loading}
            title="Refresh auctions"
            className="px-2.5 py-1.5 bg-gray-800 border border-gray-700 rounded text-gray-400 hover:text-white hover:bg-gray-700 transition-colors text-sm shrink-0 disabled:opacity-50"
          >↻</button>
        </div>

        {/* Live / Ended / Recent tabs */}
        {(() => {
          const endedCount  = endedCache.length
          const recentCount = recentlyViewed.length
          const tabCls = active => `px-3 py-1.5 text-xs font-medium border-b-2 transition-colors mr-1 ${
            active ? 'text-white border-bw-blue' : 'text-gray-500 border-transparent hover:text-gray-300'
          }`
          return (
            <div role="tablist" aria-label="Catalog lists" className="flex items-center flex-wrap gap-0 px-3 sm:px-5 pt-3 border-b border-gray-800">
              <button role="tab" aria-selected={activeTab === TABS.LIVE} onClick={() => setActiveTab(TABS.LIVE)} className={tabCls(activeTab === TABS.LIVE)}>
                Live Auctions {activeTab === TABS.LIVE && !loading && <span className="text-gray-500 ml-1">({catalogItems.length})</span>}
              </button>
              <button role="tab" aria-selected={buyNowMode} onClick={() => setActiveTab(TABS.BUY_NOW)} className={tabCls(buyNowMode)}>
                Buy It Now {buyNowMode && !loading && <span className="text-gray-500 ml-1">({catalogItems.length})</span>}
              </button>
              <button role="tab" aria-selected={activeTab === TABS.ENDED} onClick={() => setActiveTab(TABS.ENDED)} className={tabCls(activeTab === TABS.ENDED)}>
                Ended {endedCount > 0 && <span className="text-gray-500 ml-1">({endedCount})</span>}
              </button>
              <button role="tab" aria-selected={activeTab === TABS.RECENT} onClick={() => setActiveTab(TABS.RECENT)} className={tabCls(activeTab === TABS.RECENT)}>
                Recent {recentCount > 0 && <span className="text-gray-500 ml-1">({recentCount})</span>}
              </button>
            </div>
          )
        })()}

        {/* Results */}
        <div ref={scrollerRef} role="region" aria-label="Browse listings" className="flex-1 overflow-y-auto p-5">
          {browsingCatalog && searchError && (
            <p role="alert" className="mb-4 text-sm text-bw-red">{searchError}</p>
          )}
          {shelfVisible && availableCategories.length > 0 && (
            <section aria-label="Category shelf" className="mb-5">
              <h2 className="text-sm font-semibold text-white mb-2">Browse by category</h2>
              <div className="flex gap-2 overflow-x-auto pb-2">
                <button type="button" onClick={() => setCategories([])} aria-pressed={!categories.length}
                  className={`btn shrink-0 ${categories.length ? 'btn-secondary' : 'btn-primary'}`}>All categories</button>
                {availableCategories.map(category => (
                  <button key={category} type="button" onClick={() => toggleCategory(category)}
                    aria-pressed={categories.includes(category)}
                    className={`btn shrink-0 max-w-48 whitespace-normal text-left ${categories.includes(category) ? 'btn-primary' : 'btn-secondary'}`}>
                    {category}
                  </button>
                ))}
              </div>
            </section>
          )}
          {activeTab === TABS.RECENT ? (
            /* ── Recently viewed tab (Feature 10) ────────────────────────── */
            recentlyViewed.length === 0 ? (
              <div className="flex items-center justify-center h-40">
                <p className="text-gray-500 text-sm">No recently viewed auctions yet.</p>
              </div>
            ) : (
              <div>
                <div className="flex items-center justify-between mb-3">
                  <p className="text-xs text-gray-500">Last {recentlyViewed.length} viewed auction{recentlyViewed.length !== 1 ? 's' : ''}</p>
                  <button
                    onClick={() => { setRecentlyViewed([]); localStorage.removeItem(LS_RECENTLY) }}
                    className="text-xs text-gray-500 hover:text-bw-red transition-colors"
                  >✕ Clear history</button>
                </div>
                <div className={layout !== 'list'
                  ? GRID_COLS[layout]
                  : 'rounded-lg border border-gray-800 overflow-hidden'}>
                  {layout === 'list' && (
                    <table className="w-full text-xs">
                      <thead>
                        <tr className="bg-gray-800/80 text-gray-400 border-b border-gray-700">
                          <th className="w-10 px-2 py-2"></th>
                          <th className="px-3 py-2 text-left font-medium">Title</th>
                          <th className="px-3 py-2 text-left font-medium whitespace-nowrap">Condition</th>
                          <th className="px-3 py-2 text-right font-medium whitespace-nowrap">Bid</th>
                          <th className="px-3 py-2 text-right font-medium whitespace-nowrap">Retail</th>
                        </tr>
                      </thead>
                      <tbody>
                        {recentDisplayItems.map((ra, idx) => {
                          const item   = ra.item || {}
                          const wb     = ra.winningBid || {}
                          const imgUrl = getItemImage(item)
                          return (
                            <tr key={ra.id}
                              onClick={() => { setDetailTarget(ra); recordView(ra) }}
                              className={`border-b border-gray-800/60 hover:bg-gray-800/50 cursor-pointer transition-colors ${idx % 2 === 0 ? '' : 'bg-gray-900/30'}`}>
                              <td className="px-2 py-1.5">
                                {imgUrl ? <img src={imgUrl} alt="" className="w-8 h-8 object-cover rounded bg-gray-700" loading="lazy" onError={e => { e.currentTarget.style.display = 'none' }} />
                                  : <div className="w-8 h-8 rounded bg-gray-700" />}
                              </td>
                              <td className="px-3 py-1.5 text-white font-medium max-w-xs"><span className="line-clamp-2">{item.title || '(Untitled)'}</span></td>
                              <td className="px-3 py-1.5"><ConditionBadge condition={item.condition} /></td>
                              <td className="px-3 py-1.5 text-right font-mono text-white">{wb.amount ? `$${wb.amount.toFixed(2)}` : '—'}</td>
                              <td className="px-3 py-1.5 text-right font-mono text-gray-400">{item.price ? `$${item.price.toFixed(2)}` : '—'}</td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  )}
                  {layout !== 'list' && recentDisplayItems.map(ra => {
                    const item   = ra.item || {}
                    const wb     = ra.winningBid || {}
                    const imgUrl = getItemImage(item)
                    const secsLeft = ra.endDate ? (new Date(ra.endDate) - Date.now()) / 1000 : null
                    const isEnded  = secsLeft !== null && secsLeft <= 0
                    return (
                      <div key={ra.id}
                        role="button"
                        tabIndex={0}
                        aria-label={`View auction details for ${item.title || 'untitled auction'}`}
                        onClick={() => { setDetailTarget(ra); recordView(ra) }}
                        onKeyDown={activateOnEnterOrSpace(() => { setDetailTarget(ra); recordView(ra) })}
                        className={`bg-gray-800/60 rounded-lg flex flex-col hover:bg-gray-750 transition-colors cursor-pointer overflow-hidden border border-gray-700/30 ${isEnded ? 'opacity-60' : ''}`}>
                        {imgUrl
                          ? <div className={`w-full ${IMG_H[layout]} bg-gray-950 flex items-center justify-center overflow-hidden`}>
                              <img src={imgUrl} alt={item.title || ''} className={`max-w-full ${IMG_MAXH[layout]} object-contain`} loading="lazy" onError={e => { e.currentTarget.parentElement.style.display = 'none' }} />
                            </div>
                          : <div className={`w-full ${IMG_H[layout]} bg-gray-800 flex items-center justify-center text-gray-600 text-2xl`}>⬜</div>
                        }
                        <div className="p-3 flex flex-col flex-1">
                          <h3 className="text-base font-medium text-white leading-snug mb-2 line-clamp-2 flex-1">{item.title || '(Untitled)'}</h3>
                          <div className="space-y-0.5 text-xs text-gray-400 mb-2">
                            <div className="flex justify-between"><span>Bid</span><span className="text-white">{wb.amount ? `$${wb.amount.toFixed(2)}` : '—'}</span></div>
                            {item.condition && <div><ConditionBadge condition={item.condition} /></div>}
                          </div>
                          <div className="mt-auto w-full py-1.5 bg-gray-700 text-gray-400 rounded text-xs font-medium text-center">
                            {isEnded ? 'Ended' : secsLeft != null ? fmtSecs(secsLeft) + ' left' : 'View'}
                          </div>
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>
            )
          ) : activeTab === TABS.ENDED ? (
            /* ── Ended auctions tab ───────────────────────────────────────── */
            endedCache.length === 0 ? (
              <div className="flex items-center justify-center h-40">
                <p className="text-gray-500 text-sm">No ended auctions in the past 7 days.</p>
              </div>
            ) : (
              <div className={layout !== 'list'
                ? GRID_COLS[layout]
                : 'rounded-lg border border-gray-800 overflow-hidden'}>
                {layout === 'list' && (
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="bg-gray-800/80 text-gray-400 border-b border-gray-700">
                        <th className="w-10 px-2 py-2"></th>
                        <th className="px-3 py-2 text-left font-medium">Title</th>
                        <th className="px-3 py-2 text-right font-medium">Final Bid</th>
                        <th className="px-3 py-2 text-right font-medium">Retail</th>
                        <th className="px-3 py-2 text-right font-medium">Ended</th>
                        <th className="px-2 py-2"></th>
                      </tr>
                    </thead>
                    <tbody>
                      {[...endedCache].filter(e => !search || (e.auction.item?.title || '').toLowerCase().includes(search.toLowerCase())).sort((a, b) => b.endedAt - a.endedAt).map(({ auction: ea }, idx) => {
                        const item = ea.item || {}
                        const wb = ea.winningBid || {}
                        const bidAmt = wb.amount || 0
                        const retail = item.price || 0
                        const imgUrl = getItemImage(item)
                        return (
                          <tr key={ea.id} role="button" tabIndex={0} aria-label={`View auction details for ${item.title || 'untitled auction'}`} onClick={() => { setDetailTarget(ea); recordView(ea) }} onKeyDown={activateOnEnterOrSpace(() => { setDetailTarget(ea); recordView(ea) })}
                            className={`border-b border-gray-800/60 hover:bg-gray-800/50 cursor-pointer transition-colors ${idx % 2 === 0 ? '' : 'bg-gray-900/30'}`}>
                            <td className="px-2 py-1.5">
                              {imgUrl ? <img src={imgUrl} alt="" className="w-8 h-8 object-cover rounded bg-gray-700 opacity-60" loading="lazy" onError={e => { e.currentTarget.style.display = 'none' }} />
                                : <div className="w-8 h-8 rounded bg-gray-700" />}
                            </td>
                            <td className="px-3 py-1.5 text-gray-400 max-w-xs"><span className="line-clamp-2">{item.title || '(Untitled)'}</span></td>
                            <td className="px-3 py-1.5 text-right font-mono text-gray-400">{bidAmt ? `$${bidAmt.toFixed(2)}` : '—'}</td>
                            <td className="px-3 py-1.5 text-right font-mono text-gray-500">{retail ? `$${retail.toFixed(2)}` : '—'}</td>
                            <td className="px-3 py-1.5 text-right text-gray-500 whitespace-nowrap text-xs">
                              {new Date(ea.endDate).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
                            </td>
                            {/* Feature 13: Find Similar */}
                            <td className="px-2 py-1.5">
                              <button
                                onClick={e => {
                                  e.stopPropagation()
                                  const words = (ea.item?.title || '').split(/\s+/).slice(0, 3).join(' ')
                                  setSearch(words)
                                  setActiveTab(TABS.LIVE)
                                }}
                                className="text-xs text-bw-blue hover:text-bw-blue/80 transition-colors whitespace-nowrap"
                              >
                                Find Similar →
                              </button>
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                )}
                {layout !== 'list' && [...endedCache].filter(e => !search || (e.auction.item?.title || '').toLowerCase().includes(search.toLowerCase())).sort((a, b) => b.endedAt - a.endedAt).map(({ auction: ea }) => {
                  const item = ea.item || {}
                  const wb = ea.winningBid || {}
                  const bidAmt = wb.amount || 0
                  const retail = item.price || 0
                  const imgUrl = getItemImage(item)
                  return (
                    <div key={ea.id} role="button" tabIndex={0} aria-label={`View auction details for ${item.title || 'untitled auction'}`} onClick={() => { setDetailTarget(ea); recordView(ea) }} onKeyDown={activateOnEnterOrSpace(() => { setDetailTarget(ea); recordView(ea) })}
                      className="bg-gray-800/60 rounded-lg flex flex-col hover:bg-gray-750 transition-colors cursor-pointer overflow-hidden border border-gray-700/30 opacity-75">
                      {imgUrl
                        ? <div className={`w-full ${IMG_H[layout]} bg-gray-950 flex items-center justify-center overflow-hidden`}>
                            <img src={imgUrl} alt={item.title || ''} className={`max-w-full ${IMG_MAXH[layout]} object-contain grayscale`} loading="lazy" onError={e => { e.currentTarget.parentElement.style.display = 'none' }} />
                          </div>
                        : <div className={`w-full ${IMG_H[layout]} bg-gray-800 flex items-center justify-center text-gray-600 text-2xl`}>⬜</div>
                      }
                      <div className="p-3 flex flex-col flex-1">
                        <h3 className="text-base font-medium text-gray-400 leading-snug mb-2 line-clamp-2 flex-1">{item.title || '(Untitled)'}</h3>
                        <div className="space-y-0.5 text-xs text-gray-500 mb-2">
                          <div className="flex justify-between"><span>Final bid</span><span>{bidAmt ? `$${bidAmt.toFixed(2)}` : '—'}</span></div>
                          <div className="flex justify-between"><span>Retail</span><span>{retail ? `$${retail.toFixed(2)}` : '—'}</span></div>
                        </div>
                        <div className="mt-auto w-full py-1.5 bg-gray-700 text-gray-500 rounded text-xs font-medium text-center">Ended</div>
                        {/* Feature 13: Find Similar */}
                        <button
                          onClick={e => {
                            e.stopPropagation()
                            const words = (ea.item?.title || '').split(/\s+/).slice(0, 3).join(' ')
                            setSearch(words)
                            setActiveTab(TABS.LIVE)
                          }}
                          className="text-xs text-bw-blue hover:text-bw-blue/80 transition-colors mt-1 text-center w-full"
                        >
                          Find Similar →
                        </button>
                      </div>
                    </div>
                  )
                })}
              </div>
            )
          ) : loading ? (
            <div className="flex items-center justify-center h-40">
              <p className="text-gray-400 text-sm">{buyNowMode ? 'Loading Buy It Now offers…' : 'Loading auctions…'}</p>
            </div>
          ) : catalogItems.length === 0 ? (
            <div className="flex items-center justify-center h-40">
              <p className="text-gray-500 text-sm">{buyNowMode ? 'No Buy It Now offers found. Try adjusting your filters.' : 'No auctions found. Try adjusting your filters.'}</p>
            </div>
          ) : view === 'split' ? (
            <SplitListings key={`${loginId}:${activeTab}`} items={catalogItems} loginId={loginId}
              selected={selected} onSelect={toggleSelect} onDetails={openListing} />
          ) : buyNowMode ? (
            <OfferCards offers={catalogItems} layout={layout} onDetails={openListing} />
          ) : layout !== 'list' ? (
            /* ── Grid layout (small / medium / large) ────────────────────── */
            <div className={GRID_COLS[layout]}>
              {catalogItems.map(auction => {
                const item     = auction.item || {}
                const wb       = auction.winningBid || {}
                const endDate  = auction.endDate
                const secsLeft = endDate ? (new Date(endDate) - Date.now()) / 1000 : null
                const retail   = item.price || 0
                const bidAmt   = wb.amount || 0
                const offPct   = retail && bidAmt ? Math.round(100 * (1 - bidAmt / retail)) : null
                const imgUrl   = getItemImage(item)

                const cardSnipe = mappedAuctionValue(snipesMap, auction)
                const bidCount = auction.bidCount ?? auction.numberOfBids ?? auction.bid_count ?? 0
                return (
                  <div
                    key={auction.id}
                    data-auction-id={auction.id}
                    data-auction-ends-at={auction.endDate}
                    role="button"
                    tabIndex={0}
                    aria-label={`View auction details for ${item.title || 'untitled auction'}`}
                    className="bg-gray-800 rounded-lg flex flex-col hover:bg-gray-750 transition-colors cursor-pointer overflow-hidden border border-gray-700/50 relative"
                    onClick={() => { setDetailTarget(auction); recordView(auction) }}
                    onKeyDown={activateOnEnterOrSpace(() => { setDetailTarget(auction); recordView(auction) })}
                  >
                    {/* Bulk select checkbox (Feature 7) */}
                    <div className="absolute top-2 right-2 z-10" onClick={e => e.stopPropagation()}>
                      <input type="checkbox"
                        aria-label={`Select ${item.title || 'auction'}`}
                        checked={selected.has(auction.id)}
                        onChange={() => toggleSelect(auction.id)}
                        className="w-4 h-4 accent-bw-blue" />
                    </div>
                    {cardSnipe && (
                      <div className="absolute top-2 left-2 z-10 bg-bw-blue text-white text-xs px-1.5 py-0.5 rounded-full font-medium flex items-center gap-1 shadow">
                        ⚡ Sniped ${cardSnipe.bid_amount.toFixed(2)}
                      </div>
                    )}
                    {/* Photo */}
                    {imgUrl ? (
                      <div className={`w-full ${IMG_H[layout]} bg-gray-950 flex items-center justify-center overflow-hidden`}>
                        <img
                          src={imgUrl}
                          alt={item.title || ''}
                          className={`max-w-full ${IMG_MAXH[layout]} object-contain`}
                          loading="lazy"
                          onError={e => { e.currentTarget.parentElement.style.display = 'none' }}
                        />
                      </div>
                    ) : (
                      <div className={`w-full ${IMG_H[layout]} bg-gray-800 flex items-center justify-center text-gray-600 text-2xl`}>⬜</div>
                    )}

                    <div className="p-3 flex flex-col flex-1">
                      {/* Title */}
                      <h3 className="text-base font-medium text-gray-300 leading-snug mb-2 line-clamp-2 flex-1">
                        {item.title || '(Untitled)'}
                      </h3>

                      {/* Key stats: bid + time */}
                      <div className="flex items-end justify-between mb-2">
                        <div>
                          <div className="text-base font-bold text-white tabular-nums leading-none">
                            {bidAmt ? `$${bidAmt.toFixed(2)}` : '—'}
                          </div>
                          {auction.isWatchedCache && (
                            <div className="text-xs text-bw-yellow mt-0.5">Saved bid</div>
                          )}
                          {retail > 0 && offPct != null && (
                            <div className="text-xs text-bw-green mt-0.5">{offPct}% off retail</div>
                          )}
                        </div>
                        {secsLeft != null && (
                          <div className={`text-right ${secsLeft < 300 ? 'text-bw-yellow' : 'text-gray-400'}`}>
                            <div className={`text-sm font-semibold tabular-nums leading-none ${secsLeft < 300 ? 'text-bw-yellow' : 'text-gray-300'}`}>
                              {fmtSecs(secsLeft)}
                            </div>
                            <div className="text-xs mt-0.5 text-gray-500">left</div>
                          </div>
                        )}
                      </div>

                      {/* Supporting details */}
                      <div className="flex items-center justify-between mb-3 text-xs text-gray-500">
                        {item.condition && <ConditionBadge condition={item.condition} />}
                        <div className="flex items-center gap-1 ml-auto">
                          <BidCountBadge count={bidCount} />
                          {auction.storeLocation && (
                            <span className="truncate max-w-[80px]">{auction.storeLocation.name}</span>
                          )}
                        </div>
                      </div>

                      {(() => {
                        const isEnded = secsLeft !== null && secsLeft <= 0
                        return (
                          <button
                            onClick={e => { e.stopPropagation(); if (!isEnded) setSnipeTarget(auction) }}
                            disabled={isEnded}
                            className={`mt-auto w-full py-1.5 rounded text-xs font-semibold transition-colors ${
                              isEnded
                                ? 'bg-gray-700/50 text-gray-600 cursor-not-allowed'
                                : 'bg-bw-blue text-white hover:bg-bw-blue/85'
                            }`}
                          >
                            {isEnded ? 'Ended' : 'Snipe This'}
                          </button>
                        )
                      })()}
                    </div>
                  </div>
                )
              })}
            </div>
          ) : (
            /* ── List layout ─────────────────────────────────────────────── */
            <div className="rounded-lg border border-gray-800 overflow-hidden">
              <table className="w-full text-xs">
                <thead>
                  <tr className="bg-gray-800/80 text-gray-400 border-b border-gray-700">
                    <th className="w-8 px-2 py-2"></th>
                    <th className="w-10 px-2 py-2"></th>
                    <th className="px-3 py-2 text-left font-medium">Title</th>
                    <th className="px-3 py-2 text-left font-medium whitespace-nowrap">Condition</th>
                    <th className="px-3 py-2 text-right font-medium whitespace-nowrap">Bid</th>
                    <th className="px-3 py-2 text-right font-medium whitespace-nowrap">Retail</th>
                    <th className="px-3 py-2 text-right font-medium whitespace-nowrap">Off%</th>
                    <th className="px-3 py-2 text-right font-medium whitespace-nowrap">Time Left</th>
                    <th className="px-3 py-2 text-left font-medium whitespace-nowrap">Location</th>
                    <th className="px-2 py-2"></th>
                  </tr>
                </thead>
                <tbody>
                  {catalogItems.map((auction, idx) => {
                    const item     = auction.item || {}
                    const wb       = auction.winningBid || {}
                    const endDate  = auction.endDate
                    const secsLeft = endDate ? (new Date(endDate) - Date.now()) / 1000 : null
                    const retail   = item.price || 0
                    const bidAmt   = wb.amount || 0
                    const offPct   = retail && bidAmt ? Math.round(100 * (1 - bidAmt / retail)) : null
                    const imgUrl   = getItemImage(item)
                    const loc      = auction.storeLocation
                    const locStr   = loc ? ([loc.city, loc.state].filter(Boolean).join(', ') || loc.name || '') : ''
                    const rowSnipe = mappedAuctionValue(snipesMap, auction)
                    const bidCount = auction.bidCount ?? auction.numberOfBids ?? auction.bid_count ?? 0

                    return (
                      <tr
                        key={auction.id}
                        data-auction-id={auction.id}
                        data-auction-ends-at={auction.endDate}
                        role="button"
                        tabIndex={0}
                        aria-label={`View auction details for ${item.title || 'untitled auction'}`}
                        className={`border-b border-gray-800/60 hover:bg-gray-800/50 cursor-pointer transition-colors ${idx % 2 === 0 ? '' : 'bg-gray-900/30'}`}
                        onClick={() => { setDetailTarget(auction); recordView(auction) }}
                        onKeyDown={activateOnEnterOrSpace(() => { setDetailTarget(auction); recordView(auction) })}
                      >
                        {/* Bulk select checkbox (Feature 7) */}
                        <td className="px-2 py-1.5" onClick={e => e.stopPropagation()}>
                          <input type="checkbox"
                            aria-label={`Select ${item.title || 'auction'}`}
                            checked={selected.has(auction.id)}
                            onChange={() => toggleSelect(auction.id)}
                            className="w-4 h-4 accent-bw-blue" />
                        </td>
                        {/* Thumbnail */}
                        <td className="px-2 py-1.5">
                          {imgUrl ? (
                            <img
                              src={imgUrl}
                              alt=""
                              className="w-8 h-8 object-cover rounded bg-gray-700"
                              loading="lazy"
                              onError={e => { e.currentTarget.style.display = 'none' }}
                            />
                          ) : (
                            <div className="w-8 h-8 rounded bg-gray-700" />
                          )}
                        </td>
                        {/* Title */}
                        <td className="px-3 py-1.5 text-white font-medium max-w-xs">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="line-clamp-2 leading-snug">{item.title || '(Untitled)'}</span>
                            {rowSnipe && (
                              <span className="shrink-0 bg-bw-blue/20 text-bw-blue text-xs px-1.5 py-0.5 rounded-full font-medium whitespace-nowrap">
                                ⚡ ${rowSnipe.bid_amount.toFixed(2)}
                              </span>
                            )}
                          </div>
                        </td>
                        {/* Condition */}
                        <td className="px-3 py-1.5 whitespace-nowrap"><ConditionBadge condition={item.condition} /></td>
                        {/* Bid */}
                        <td className="px-3 py-1.5 text-right font-mono font-semibold text-white whitespace-nowrap">
                          <span className="flex items-center justify-end gap-1">
                            {bidAmt ? `$${bidAmt.toFixed(2)}` : '—'}
                            <BidCountBadge count={bidCount} />
                          </span>
                          {auction.isWatchedCache && (
                            <span className="block text-xs text-bw-yellow font-normal">Saved bid</span>
                          )}
                        </td>
                        {/* Retail */}
                        <td className="px-3 py-1.5 text-right font-mono text-gray-400 whitespace-nowrap">
                          {retail ? `$${retail.toFixed(2)}` : '—'}
                        </td>
                        {/* Off% */}
                        <td className="px-3 py-1.5 text-right whitespace-nowrap">
                          {offPct != null ? (
                            <span className="text-bw-green font-medium">{offPct}%</span>
                          ) : '—'}
                        </td>
                        {/* Time left */}
                        <td className={`px-3 py-1.5 text-right font-mono whitespace-nowrap ${secsLeft != null && secsLeft < 300 ? 'text-bw-yellow' : 'text-gray-400'}`}>
                          {secsLeft != null ? fmtSecs(secsLeft) : '—'}
                        </td>
                        {/* Location */}
                        <td className="px-3 py-1.5 text-gray-400 whitespace-nowrap max-w-[120px] truncate">{locStr || '—'}</td>
                        {/* Snipe button */}
                        <td className="px-2 py-1.5">
                          <button
                            onClick={e => { e.stopPropagation(); setSnipeTarget(auction) }}
                            className="px-2.5 py-1 bg-bw-blue/20 hover:bg-bw-blue/50 text-bw-blue rounded text-xs font-medium transition-colors whitespace-nowrap"
                          >
                            Snipe
                          </button>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
          {/* Infinite scroll sentinel */}
          <div ref={sentinelRef} className="py-3 flex justify-center">
            {loadingMore && <span className="text-gray-500 text-xs">Loading more…</span>}
            {!loadingMore && !hasMore && items.length > 0 && (
              <span className="text-gray-600 text-xs">— End of results —</span>
            )}
            {/* Feature 12: "Load more" button when auto-load cap is reached */}
            {!loadingMore && hasMore && capReached && (
              <button
                onClick={() => {
                  setCapReached(false)
                  autoLoadCountRef.current = 0
                  loadMoreRef.current()
                }}
                className="px-4 py-2 bg-gray-800 hover:bg-gray-700 border border-gray-700 rounded text-sm text-gray-300 transition-colors"
              >
                Load more results
              </button>
            )}
          </div>
        </div>
      </div>

      {/* ── Auction detail modal (click on card) ─────────────────────────── */}
      {detailTarget?.offerId && (
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-50 p-4"
          onClick={e => { if (e.target === e.currentTarget) setDetailTarget(null) }}>
          <DialogPanel labelledBy="offer-preview-title" onClose={() => setDetailTarget(null)}
            className="card w-full max-w-lg max-h-[90dvh] overflow-y-auto p-4">
            <div className="flex justify-between items-center mb-3">
              <h2 id="offer-preview-title" className="text-base font-semibold text-white">Buy It Now</h2>
              <button type="button" className="btn btn-ghost" onClick={() => setDetailTarget(null)}>Close</button>
            </div>
            <ListingPreview key={detailTarget.id} listing={detailTarget} />
          </DialogPanel>
        </div>
      )}
      {detailTarget && !detailTarget.offerId && (
        <AuctionDetailModal
          auction={detailTarget}
          loginId={loginId}
          logins={logins}
          defaultSnipeSec={defaultSec}
          priceCache={priceCache}
          onClose={() => setDetailTarget(null)}
          snipe={mappedAuctionValue(snipesMap, detailTarget)}
          watchlist={watchlist}
          onWatchToggle={handleWatchToggle}
          onSnipeCancel={async id => {
            const res = await del(`/snipes/${id}`)
            if (!res.ok) { const err = await res.json().catch(() => ({})); throw new Error(err.detail || 'Failed') }
            reloadSnipes()
          }}
          onSnipeUpdate={async (id, updates) => {
            const res = await put(`/snipes/${id}`, updates)
            if (!res.ok) { const err = await res.json().catch(() => ({})); throw new Error(err.detail || 'Failed') }
            reloadSnipes()
          }}
          onSnipe={async payload => {
            const res = await post('/snipes', payload)
            if (!res.ok) {
              const err = await res.json().catch(() => ({}))
              throw new Error(err.detail || 'Failed to create snipe')
            }
            setSnipeSuccess(`Snipe added: ${detailTarget?.item?.title || detailTarget?.id || ''}`)
            setTimeout(() => setSnipeSuccess(''), 5000)
            reloadSnipes()
          }}
        />
      )}

      {/* ── Snipe modal (from card "Snipe This" button) ───────────────────── */}
      {snipeTarget && (
        <SnipeModal
          auction={snipeTarget}
          logins={logins}
          defaultSnipeSec={defaultSec}
          onClose={() => setSnipeTarget(null)}
          onSubmit={handleSnipeSubmit}
        />
      )}

      {/* ── Bulk snipe modal (Feature 7) ──────────────────────────────────── */}
      {bulkSnipeOpen && activeTab === TABS.LIVE && (
        <BulkSnipeModal
          auctions={catalogItems.filter(a => selected.has(a.id))}
          logins={logins}
          defaultSnipeSec={defaultSec}
          onClose={() => { setBulkSnipeOpen(false); setSelected(new Set()) }}
          onSubmit={handleSnipeSubmit}
        />
      )}

      {/* ── Bulk action bar (Feature 7) — sticky when items are selected ─── */}
      {selected.size > 0 && activeTab === TABS.LIVE && (
        <div className="fixed bottom-0 left-0 right-0 bg-gray-900/95 backdrop-blur border-t border-gray-700 px-5 py-3 flex items-center gap-3 z-20 shadow-2xl">
          <span className="text-sm text-gray-300 font-medium">{selected.size} selected</span>
          <button
            onClick={() => setBulkSnipeOpen(true)}
            className="px-4 py-1.5 bg-bw-blue rounded text-sm hover:bg-bw-blue/85 font-medium transition-colors"
          >⚡ Snipe Selected</button>
          <button
            onClick={() => setSelected(new Set())}
            className="px-3 py-1.5 bg-gray-700 hover:bg-gray-600 rounded text-sm transition-colors"
          >Clear</button>
        </div>
      )}
    </div>
  )
}
