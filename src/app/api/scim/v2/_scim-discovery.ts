import { MAX_PAGE_SIZE } from './_scim-protocol';

/** The SCIM discovery documents (RFC 7643 §5-7), describing exactly what the routes here do. */

const USER_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:User';
const GROUP_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:Group';

export const SERVICE_PROVIDER_CONFIG = {
  authenticationSchemes: [
    {
      description: 'A SCIM token created in the workspace security settings',
      name: 'Bearer token',
      primary: true,
      type: 'oauthbearertoken',
    },
  ],
  bulk: { maxOperations: 0, maxPayloadSize: 0, supported: false },
  changePassword: { supported: false },
  etag: { supported: false },
  filter: { maxResults: MAX_PAGE_SIZE, supported: true },
  patch: { supported: true },
  schemas: ['urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig'],
  sort: { supported: false },
};

const resourceType = (name: string, schema: string) => ({
  endpoint: `/${name}s`,
  id: name,
  name,
  schema,
  schemas: ['urn:ietf:params:scim:schemas:core:2.0:ResourceType'],
});

export const RESOURCE_TYPES = [
  resourceType('User', USER_SCHEMA),
  resourceType('Group', GROUP_SCHEMA),
];

const attribute = (name: string, type: string, extra: Record<string, unknown> = {}) => ({
  caseExact: false,
  multiValued: false,
  mutability: 'readWrite',
  name,
  required: false,
  returned: 'default',
  type,
  uniqueness: 'none',
  ...extra,
});

export const SCHEMAS = [
  {
    attributes: [
      // The address identifies the account and cannot be changed through SCIM.
      attribute('userName', 'string', {
        mutability: 'immutable',
        required: true,
        uniqueness: 'server',
      }),
      attribute('name', 'complex', { subAttributes: [attribute('formatted', 'string')] }),
      attribute('displayName', 'string'),
      attribute('active', 'boolean'),
      attribute('emails', 'complex', {
        multiValued: true,
        mutability: 'readOnly',
        subAttributes: [
          attribute('value', 'string', { mutability: 'readOnly' }),
          attribute('primary', 'boolean', { mutability: 'readOnly' }),
        ],
      }),
    ],
    id: USER_SCHEMA,
    name: 'User',
    schemas: ['urn:ietf:params:scim:schemas:core:2.0:Schema'],
  },
  {
    attributes: [
      attribute('displayName', 'string', { required: true }),
      attribute('members', 'complex', {
        multiValued: true,
        subAttributes: [
          attribute('value', 'string', { mutability: 'immutable' }),
          attribute('display', 'string', { mutability: 'readOnly' }),
        ],
      }),
    ],
    id: GROUP_SCHEMA,
    name: 'Group',
    schemas: ['urn:ietf:params:scim:schemas:core:2.0:Schema'],
  },
];
