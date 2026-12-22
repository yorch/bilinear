import { scimError, withScim } from '../_scim-auth';

/** Any other SCIM path: a SCIM error, where Next would answer with an HTML page. */
const notFound = withScim<{ rest: string[] }>('unknown', async () =>
  scimError(404, 'Resource not found'),
);

export {
  notFound as DELETE,
  notFound as GET,
  notFound as PATCH,
  notFound as POST,
  notFound as PUT,
};
