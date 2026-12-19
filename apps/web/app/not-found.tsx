import type { Metadata } from 'next';

export const metadata: Metadata = { title: 'Page not found' };

/**
 * Any address that is no page, answered with a 404 status. The root layout's shell shows the 404
 * view in place of the views (it reads the path, as for every route).
 */
export default function NotFoundRoute() {
  return null;
}
