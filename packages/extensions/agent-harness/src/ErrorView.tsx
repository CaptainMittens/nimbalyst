/**
 * The error view: the list of problems that stop a `.harness` file from opening.
 *
 * The editor shows this view in place of the canvas when the file has an error. Each
 * problem shows its message and the line where it starts, so the user can find it in
 * the source.
 */
import type { JSX } from 'react';
import type { Issue } from './schema';

/**
 * Lists every error of a harness file with its line number.
 *
 * Args:
 *     props::{ errors: Issue[] }
 *         `errors` holds the problems from `parseHarness`. An error with no line shows
 *         its message only.
 *
 * Returns:
 *     JSX.Element
 *         The list, with the class `harness-error-view` on its root. Each problem has
 *         the class `harness-error-view-item`.
 */
export function ErrorView(props: { errors: Issue[] }): JSX.Element {
  const { errors } = props;
  return (
    <div
      className="harness-error-view select-text"
      role="alert"
      style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: 16, color: 'var(--nim-text)' }}
    >
      <h3 className="harness-error-view-title" style={{ margin: 0 }}>
        This harness file has {errors.length === 1 ? 'an error' : 'errors'}, so the canvas is hidden
      </h3>
      <ul className="harness-error-view-list" style={{ margin: 0, paddingLeft: 20 }}>
        {errors.map((error, index) => (
          <li key={`${index}:${error.line ?? 'none'}:${error.message}`} className="harness-error-view-item">
            <span className="harness-error-view-message" style={{ color: 'var(--nim-error)' }}>
              {error.message}
            </span>
            {error.line !== null && (
              <span className="harness-error-view-line" style={{ marginLeft: 8, color: 'var(--nim-text-muted)' }}>
                {`line ${error.line}`}
              </span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
