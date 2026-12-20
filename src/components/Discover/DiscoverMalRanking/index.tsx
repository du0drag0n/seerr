// lemoncore: "See all" page for a MyAnimeList ranking slider.
import Header from '@app/components/Common/Header';
import ListView from '@app/components/Common/ListView';
import PageTitle from '@app/components/Common/PageTitle';
import useDiscover from '@app/hooks/useDiscover';
import ErrorPage from '@app/pages/_error';
import type { MovieResult, TvResult } from '@server/models/Search';
import { useRouter } from 'next/router';

const fallbackTitles: Record<string, string> = {
  airing: 'MAL Top Airing',
  popular: 'MAL Most Popular',
  upcoming: 'MAL Top Upcoming',
  top: 'MAL Top Anime',
};

const DiscoverMalRanking = () => {
  const router = useRouter();
  const list = router.query.list as string;
  const title =
    (router.query.title as string) || fallbackTitles[list] || 'MyAnimeList';

  const {
    isLoadingInitialData,
    isEmpty,
    isLoadingMore,
    isReachingEnd,
    titles,
    fetchMore,
    error,
  } = useDiscover<TvResult | MovieResult>(`/api/v1/discover/anime/mal/${list}`);

  if (error) {
    return <ErrorPage statusCode={500} />;
  }

  return (
    <>
      <PageTitle title={title} />
      <div className="mb-5 mt-1">
        <Header>{title}</Header>
      </div>
      <ListView
        items={titles}
        isEmpty={isEmpty}
        isReachingEnd={isReachingEnd}
        isLoading={
          isLoadingInitialData || (isLoadingMore && (titles?.length ?? 0) > 0)
        }
        onScrollBottom={fetchMore}
      />
    </>
  );
};

export default DiscoverMalRanking;
