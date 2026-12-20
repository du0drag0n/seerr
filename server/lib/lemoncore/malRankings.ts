// lemoncore: MyAnimeList ranking sliders.
//
// Pulls a MyAnimeList ranking (official API v2, needs MAL_CLIENT_ID) and maps
// each MAL entry to a TMDB show or film using the Fribb anime-lists mapping
// (MAL id -> TMDB/TVDB ids). Entries the mapping does not know yet (mostly
// brand-new or upcoming titles) fall back to a TMDB title search restricted to
// Asian-language originals. Sequel seasons collapse onto their TMDB show.
import TheMovieDb from '@server/api/themoviedb';
import type { TmdbTvResult } from '@server/api/themoviedb/interfaces';
import { MediaType } from '@server/constants/media';
import Media from '@server/entity/Media';
import type { User } from '@server/entity/User';
import logger from '@server/logger';
import type { MovieResult, TvResult } from '@server/models/Search';
import axios from 'axios';

export const MAL_LISTS = {
  airing: 'airing',
  popular: 'bypopularity',
  upcoming: 'upcoming',
  top: 'all',
} as const;
export type MalListKey = keyof typeof MAL_LISTS;

const MAL_API = 'https://api.myanimelist.net/v2';
const MAPPING_URL =
  'https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-full.json';
const RANKING_SIZE = 150;
const PAGE_SIZE = 20;
const RANKING_TTL_MS = 6 * 3600 * 1000;
const MAPPING_TTL_MS = 24 * 3600 * 1000;
const ASIAN_LANGUAGES = ['ja', 'zh', 'ko'];

interface MappingEntry {
  tv?: number;
  movie?: number;
  tvdb?: number;
}
interface RankedTitle {
  mediaType: 'tv' | 'movie';
  tmdbId: number;
}
interface MalNode {
  id: number;
  title: string;
  media_type?: string;
  start_date?: string;
  alternative_titles?: { en?: string };
}

let mapping: Map<number, MappingEntry> | null = null;
let mappingLoadedAt = 0;
let mappingLoading: Promise<void> | null = null;
const rankings = new Map<
  string,
  { at: number; titles: Promise<RankedTitle[]> }
>();

export const malConfigured = (): boolean => !!process.env.MAL_CLIENT_ID;

const loadMapping = async (): Promise<void> => {
  if (mapping && Date.now() - mappingLoadedAt < MAPPING_TTL_MS) return;
  if (mappingLoading) return mappingLoading;
  mappingLoading = (async () => {
    try {
      const response = await axios.get<
        {
          mal_id?: number;
          tvdb_id?: number;
          themoviedb_id?: { tv?: number; movie?: number };
        }[]
      >(MAPPING_URL, { timeout: 60000 });
      const next = new Map<number, MappingEntry>();
      for (const entry of response.data) {
        if (!entry.mal_id) continue;
        next.set(entry.mal_id, {
          tv: entry.themoviedb_id?.tv,
          movie: entry.themoviedb_id?.movie,
          tvdb: entry.tvdb_id,
        });
      }
      mapping = next;
      mappingLoadedAt = Date.now();
      logger.info(`Loaded ${next.size} MAL id mappings`, {
        label: 'MAL Rankings',
      });
    } catch (e) {
      logger.error('Unable to download the MAL id mapping', {
        label: 'MAL Rankings',
        errorMessage: e.message,
      });
      if (!mapping) throw e;
    } finally {
      mappingLoading = null;
    }
  })();
  return mappingLoading;
};

const searchTmdb = async (
  tmdb: TheMovieDb,
  node: MalNode,
  isMovie: boolean
): Promise<RankedTitle | null> => {
  const year = node.start_date ? Number(node.start_date.slice(0, 4)) : undefined;
  const queries = [node.alternative_titles?.en, node.title].filter(
    (q): q is string => !!q
  );
  for (const query of queries) {
    const results = isMovie
      ? (await tmdb.searchMovies({ query, page: 1 })).results
      : (await tmdb.searchTvShows({ query, page: 1 })).results;
    const hit = results.find(
      (r) =>
        ASIAN_LANGUAGES.includes(r.original_language) &&
        (!year ||
          Math.abs(
            Number(
              ((r as { first_air_date?: string }).first_air_date ??
                (r as { release_date?: string }).release_date ??
                '0'
              ).slice(0, 4)
            ) - year
          ) <= 1)
    );
    if (hit) return { mediaType: isMovie ? 'movie' : 'tv', tmdbId: hit.id };
  }
  return null;
};

const resolveTitle = async (
  tmdb: TheMovieDb,
  node: MalNode
): Promise<RankedTitle | null> => {
  const isMovie = node.media_type === 'movie';
  const mapped = mapping?.get(node.id);
  if (mapped?.tv && !isMovie) return { mediaType: 'tv', tmdbId: mapped.tv };
  if (mapped?.movie) return { mediaType: 'movie', tmdbId: mapped.movie };
  if (mapped?.tv) return { mediaType: 'tv', tmdbId: mapped.tv };
  if (mapped?.tvdb) {
    const found = await tmdb.getByExternalId({
      externalId: mapped.tvdb,
      type: 'tvdb',
    });
    const show: TmdbTvResult | undefined = found.tv_results[0];
    if (show) return { mediaType: 'tv', tmdbId: show.id };
  }
  try {
    return await searchTmdb(tmdb, node, isMovie);
  } catch {
    return null;
  }
};

const buildRanking = async (list: MalListKey): Promise<RankedTitle[]> => {
  await loadMapping();
  const response = await axios.get<{ data: { node: MalNode }[] }>(
    `${MAL_API}/anime/ranking`,
    {
      headers: { 'X-MAL-CLIENT-ID': process.env.MAL_CLIENT_ID ?? '' },
      params: {
        ranking_type: MAL_LISTS[list],
        limit: RANKING_SIZE,
        fields: 'media_type,start_date,alternative_titles',
      },
      timeout: 20000,
    }
  );
  const tmdb = new TheMovieDb();
  const resolved = await Promise.all(
    response.data.data.map(({ node }) =>
      resolveTitle(tmdb, node).catch(() => null)
    )
  );
  const seen = new Set<string>();
  const titles: RankedTitle[] = [];
  for (const title of resolved) {
    if (!title) continue;
    const key = `${title.mediaType}-${title.tmdbId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    titles.push(title);
  }
  logger.debug(
    `MAL ${list}: ${titles.length} of ${response.data.data.length} titles matched`,
    { label: 'MAL Rankings' }
  );
  return titles;
};

const getRanking = (list: MalListKey): Promise<RankedTitle[]> => {
  const cached = rankings.get(list);
  if (cached && Date.now() - cached.at < RANKING_TTL_MS) return cached.titles;
  const titles = buildRanking(list);
  rankings.set(list, { at: Date.now(), titles });
  titles.catch(() => rankings.delete(list));
  return titles;
};

export const getMalRankingPage = async ({
  list,
  page,
  language,
  user,
}: {
  list: MalListKey;
  page: number;
  language?: string;
  user?: User;
}) => {
  const titles = await getRanking(list);
  const totalPages = Math.max(1, Math.ceil(titles.length / PAGE_SIZE));
  const slice = titles.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const tmdb = new TheMovieDb();

  const details = await Promise.all(
    slice.map(async (title): Promise<TvResult | MovieResult | null> => {
      try {
        if (title.mediaType === 'tv') {
          const show = await tmdb.getTvShow({ tvId: title.tmdbId, language });
          return {
            id: show.id,
            mediaType: 'tv',
            firstAirDate: show.first_air_date,
            genreIds: show.genres.map((g) => g.id),
            name: show.name,
            originCountry: show.origin_country,
            originalLanguage: show.original_language,
            originalName: show.original_name,
            overview: show.overview,
            popularity: show.popularity,
            voteAverage: show.vote_average,
            voteCount: show.vote_count,
            backdropPath: show.backdrop_path,
            posterPath: show.poster_path,
          };
        }
        const movie = await tmdb.getMovie({
          movieId: title.tmdbId,
          language,
        });
        return {
          id: movie.id,
          mediaType: 'movie',
          adult: movie.adult,
          genreIds: movie.genres.map((g) => g.id),
          originalLanguage: movie.original_language,
          originalTitle: movie.original_title,
          overview: movie.overview ?? '',
          popularity: movie.popularity,
          releaseDate: movie.release_date,
          title: movie.title,
          video: movie.video,
          voteAverage: movie.vote_average,
          voteCount: movie.vote_count,
          backdropPath: movie.backdrop_path,
          posterPath: movie.poster_path,
        };
      } catch {
        return null;
      }
    })
  );
  const results = details.filter(
    (d): d is TvResult | MovieResult => d !== null
  );

  const media = await Media.getRelatedMedia(
    user,
    results.map((r) => ({
      tmdbId: r.id,
      mediaType: r.mediaType === 'movie' ? MediaType.MOVIE : MediaType.TV,
    })),
    { includeActiveRequest: true }
  );

  return {
    page,
    totalPages,
    totalResults: titles.length,
    results: results.map((r) => ({
      ...r,
      mediaInfo: media.find(
        (m) =>
          m.tmdbId === r.id &&
          m.mediaType ===
            (r.mediaType === 'movie' ? MediaType.MOVIE : MediaType.TV)
      ),
    })),
  };
};
