import { Fragment } from 'react';
import { Link } from 'react-router';

/** One breadcrumb step; the last rendered step of a page has no `to`. */
export interface Crumb {
  label: string;
  to?: string;
}

/**
 * Breadcrumb trail rendered inside the application shell's breadcrumb slot
 * (docs/spec/09). The separators are CSS pseudo-elements; the current page is
 * marked with `aria-current`.
 */
export function Breadcrumbs({ crumbs }: { crumbs: Crumb[] }) {
  return (
    <ol className="breadcrumbs">
      {crumbs.map((crumb, index) => (
        <Fragment key={`${index}:${crumb.label}`}>
          <li>
            {crumb.to !== undefined ? (
              <Link to={crumb.to}>{crumb.label}</Link>
            ) : (
              <span aria-current="page">{crumb.label}</span>
            )}
          </li>
        </Fragment>
      ))}
    </ol>
  );
}
