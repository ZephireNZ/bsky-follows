import { createSharedComposable } from '@vueuse/core'
import { AtpAgent } from '@atproto/api'
import { until } from '@vueuse/core'
import { computed, ref } from 'vue'
import { storeToRefs } from 'pinia'
import { Follow, ProcessedState, RankedResult, useBskyStore } from '@/stores/bskyStore'

export enum CrawlMode {
  Following = 'following',
  FollowedBy = 'followed-by',
}

function bskyCrawling() {
  const { follows, userPosts, progress, identifier, rawUserCounts } = storeToRefs(useBskyStore())
  const pause = ref(false)

  const crawled = new Set<string>()

  const agent = new AtpAgent({ service: 'https://public.api.bsky.app' })

  async function getProfile(actor: string) {
    const { data, success } = await agent.getProfile({
      actor,
    })
    if (!success) throw new Error(`Failed to load profile for ${actor}`)

    return data
  }

  async function getRecentImagePosts(actor: string) {
    if (actor in userPosts.value) return userPosts.value[actor]

    const { data, success } = await agent.getAuthorFeed({
      actor,
      filter: 'posts_with_media',
      limit: 10,
    })
    if (!success) throw new Error(`Failed to load posts for ${actor}`)

    userPosts.value[actor] = data.feed
    return data.feed
  }

  async function* getAllFollowsGenerator(actor: string, limit = 1000) {
    let cursor: string | undefined = undefined
    let count: number = 0
    do {
      // Pause before continuing
      await until(pause).not.toBeTruthy()

      const { data, success } = await agent.getFollows({ actor, cursor })
      count += data.follows.length
      if (!success) throw new Error(`Failed to load follows for ${actor} `)
      for (const follow of data.follows) {
        yield follow
      }
      cursor = data.cursor
    } while (cursor !== undefined && count < limit)
  }

  async function* getAllFollowersGenerator(actor: string, limit = 1000) {
    let cursor: string | undefined = undefined
    let count: number = 0
    do {
      // Pause before continuing
      await until(pause).not.toBeTruthy()

      const { data, success } = await agent.getFollowers({ actor, cursor })
      count += data.followers.length
      if (!success) throw new Error(`Failed to load followers for ${actor} `)
      for (const follower of data.followers) {
        yield follower
      }
      cursor = data.cursor
    } while (cursor !== undefined && count < limit)
  }

  async function crawlUserFollows(user: string, mode: CrawlMode = CrawlMode.Following) {
    const chunkSize = mode == CrawlMode.Following ? 10 : 5

    // Populate top-level list of followers to crawl
    const myFollows = await Array.fromAsync(getAllFollowsGenerator(user))
    follows.value = myFollows.map((f) => ({
      ...f,
      state: ProcessedState.NotStarted,
    }))

    for (let idx = 0; idx < follows.value.length; idx += chunkSize) {
      const chunk = follows.value.slice(idx, idx + chunkSize)
      await Promise.all(chunk.map((f) => crawlUser(f, mode)))
    }
  }

  async function crawlUser(myFollow: Follow, mode: CrawlMode = CrawlMode.Following) {
    console.log(`[${myFollow.handle}] starting`)

    myFollow.state = ProcessedState.Processing

    if (mode === CrawlMode.Following) {
      await crawlFollows(myFollow)
    } else if (mode === CrawlMode.FollowedBy) {
      await crawlFollowers(myFollow)
    }
  }

  async function crawlFollows(myFollow: Follow) {
    const { followsCount } = await getProfile(myFollow.did)
    myFollow.total = followsCount
    myFollow.processed = 0
    try {
      const filtered = []
      for await (const following of getAllFollowsGenerator(myFollow.did)) {
        myFollow.processed! += 1
        if (follows.value.some((mf) => mf.did === following.did)) continue

        filtered.push(following)
      }

      console.log(`[${myFollow.handle}] found ${filtered.length} filtered followers`)

      const start = Date.now()
      rawUserCounts.value.push(...filtered.map((f) => f.did))
      console.log(`took ${Date.now() - start}ms`)

      myFollow.state = ProcessedState.Complete
      console.log(`[${myFollow.handle}] done`)
    } catch (err) {
      console.error(`Failed to crawl ${myFollow.handle}`, err)
      myFollow.state = ProcessedState.Failed
    }
  }

  async function crawlFollowers(myFollow: Follow) {
    const { followersCount } = await getProfile(myFollow.did)
    myFollow.total = followersCount
    myFollow.processed = 0
    try {
      const start = Date.now()
      for await (const follower of getAllFollowersGenerator(myFollow.did)) {
        if (crawled.has(follower.did)) continue
        crawled.add(follower.did)

        await crawlFollows({ ...follower, state: ProcessedState.NotStarted })
        myFollow.processed! += 1
      }
      console.log(`took ${Date.now() - start}ms`)

      myFollow.state = ProcessedState.Complete
      console.log(`[${myFollow.handle}] done`)
    } catch (err) {
      console.error(`Failed to crawl ${myFollow.handle}`, err)
      myFollow.state = ProcessedState.Failed
    }
  }

  const userCounts = computed<{ [did: string]: number }>(() => {
    // Sum up all the follow numbers
    return rawUserCounts.value.reduce((acc, curr) => {
      acc[curr] = (acc[curr] || 0) + 1
      return acc
    }, {} as Record<string, number>)
  })

  const ranked = computed<RankedResult[]>(() =>
    Object.entries(userCounts.value)
      .sort(([_a, a], [_b, b]) => b - a)
      .map(([did, follows], ix) => ({
        did,
        rank: ix + 1,
        follows,
      })),
  )

  return {
    follows,
    progress,
    ranked,
    pause,
    crawlUserFollows,
    getRecentImagePosts,
    getProfile,
    identifier,
    userCounts,
  }
}

export const useBskyCrawling = createSharedComposable(bskyCrawling)
