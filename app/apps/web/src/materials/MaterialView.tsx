import { useLoaderData, useLocation } from 'react-router';
import { ReplaceWith } from '../place/redirect';
import type { materialLoader } from './loader';

/** `/materials/:id`: a page by its id alone goes to its place in its space's Wiki (materials/loader.ts), keeping where it was followed from. */
export function MaterialView() {
  const data = useLoaderData() as Awaited<ReturnType<typeof materialLoader>>;
  const location = useLocation();
  return <ReplaceWith to={data.redirectTo} state={location.state} />;
}
