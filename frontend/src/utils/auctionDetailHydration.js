// Keep background detail lookups bounded so they cannot flood foreground requests.
export async function hydrateAuctionDetails(ids, { get, loginId, signal, onDetail }) {
  let nextIndex = 0
  async function worker() {
    while (!signal.aborted && nextIndex < ids.length) {
      const index = nextIndex++
      const id = ids[index]
      if (!id) continue
      let detail
      try {
        const response = await get(`/auctions/${encodeURIComponent(id)}?login_id=${encodeURIComponent(loginId)}`, { signal })
        if (!response.ok) continue
        detail = await response.json()
      } catch {
        continue
      }
      if (!signal.aborted && detail) onDetail(detail, index)
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, ids.length) }, () => worker()))
}
