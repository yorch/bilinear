// ---------------------------------------------------------------------------
// Centralized GraphQL query and mutation strings.
// Each string is a plain template literal — no code generation. Import the
// named export and pass it directly to `gql()` from `@/lib/graphql`.
// ---------------------------------------------------------------------------

// ── Auth ─────────────────────────────────────────────────────────────────────

export const EMAIL_LOGIN_MUTATION = `
  mutation EmailLogin($input: EmailLoginInput!) {
    emailLogin(input: $input) {
      success
    }
  }
`;

export const GOOGLE_AUTH_START_QUERY = `
  query GoogleAuthStart {
    googleAuthStart { url state }
  }
`;

export const GOOGLE_AUTH_EXCHANGE_MUTATION = `
  mutation GoogleAuthExchange($code: String!, $state: String!) {
    googleAuthExchange(code: $code, state: $state) {
      success
      accessToken
      refreshToken
      expiresIn
      user {
        id
        displayName
        email
      }
    }
  }
`;

export const GITHUB_AUTH_START_QUERY = `
  query GithubAuthStart {
    githubAuthStart { url state }
  }
`;

export const GITHUB_AUTH_EXCHANGE_MUTATION = `
  mutation GithubAuthExchange($code: String!, $state: String!) {
    githubAuthExchange(code: $code, state: $state) {
      success
      accessToken
      refreshToken
      expiresIn
      user {
        id
        displayName
        email
      }
    }
  }
`;

export const EMAIL_VERIFY_MUTATION = `
  mutation EmailVerify($input: EmailVerifyInput!) {
    emailVerify(input: $input) {
      success
      accessToken
      refreshToken
      expiresIn
      user {
        id
        displayName
        email
      }
    }
  }
`;

export const ORGANIZATION_CREATE_MUTATION = `
  mutation OrganizationCreate($input: OrganizationCreateInput!) {
    organizationCreate(input: $input) {
      success
      accessToken
      refreshToken
      expiresIn
      organization {
        id
        name
        urlKey
      }
    }
  }
`;

const INVITE_FIELDS = 'id email role expiresAt teams { id name }';

/**
 * Owner/admin-only, so it is issued separately and only once the roster has
 * established the viewer can manage. Folding it into the roster document
 * would save a round trip but relies on a partial response — `data` populated
 * beside a FORBIDDEN — which PATTERNS §76.1/§76.2 call out as exactly the
 * shape that makes a real failure indistinguishable from "nothing here".
 */
export const ORGANIZATION_INVITES_QUERY = `
  query OrganizationInvites {
    organizationInvites { ${INVITE_FIELDS} }
  }
`;

export const UPDATE_ORG_MEMBER_ROLE_MUTATION = `
  mutation OrganizationMemberUpdateRole($userId: ID!, $role: OrganizationRole!) {
    organizationMemberUpdateRole(userId: $userId, role: $role) { success lastSyncId }
  }
`;

export const ORGANIZATION_INVITE_CREATE_MUTATION = `
  mutation OrganizationInviteCreate($email: String!, $role: OrganizationRole!, $teamIds: [ID!]) {
    organizationInviteCreate(email: $email, role: $role, teamIds: $teamIds) {
      success
      invite { ${INVITE_FIELDS} }
    }
  }
`;

export const ORGANIZATION_INVITE_REVOKE_MUTATION = `
  mutation OrganizationInviteRevoke($id: ID!) {
    organizationInviteRevoke(id: $id) { success }
  }
`;

export const ORGANIZATION_INVITE_ACCEPT_MUTATION = `
  mutation OrganizationInviteAccept($token: String, $id: ID) {
    organizationInviteAccept(token: $token, id: $id) {
      success
      accessToken
      refreshToken
      expiresIn
      organization { id name urlKey }
    }
  }
`;

export const TEAM_JOIN_MUTATION = `
  mutation TeamJoin($teamId: ID!) {
    teamJoin(teamId: $teamId) { success lastSyncId }
  }
`;

export const ORGANIZATION_MEMBER_REMOVE_MUTATION = `
  mutation OrganizationMemberRemove($userId: ID!) {
    organizationMemberRemove(userId: $userId) { success lastSyncId }
  }
`;

export const VIEWER_ORGANIZATIONS_QUERY = `
  query ViewerOrganizations {
    viewerOrganizations {
      id
      name
      logoUrl
      role
      current
      sessionBound
    }
  }
`;

export const ORGANIZATION_SWITCH_MUTATION = `
  mutation OrganizationSwitch($organizationId: ID!) {
    organizationSwitch(organizationId: $organizationId) {
      success
      accessToken
      refreshToken
      expiresIn
      organization {
        id
        name
        urlKey
      }
    }
  }
`;

/**
 * `organization` is nullable here and non-null on the switch above: leaving
 * your last workspace legitimately lands you nowhere, so the client must be
 * able to tell "moved to another workspace" from "no workspace left".
 */
export const ORGANIZATION_LEAVE_MUTATION = `
  mutation OrganizationLeave {
    organizationLeave {
      success
      lastSyncId
      accessToken
      refreshToken
      expiresIn
      organization {
        id
        name
        urlKey
      }
    }
  }
`;

// ── Teams ─────────────────────────────────────────────────────────────────────

export const TEAM_CREATE_MUTATION = `
  mutation TeamCreate($input: TeamCreateInput!) {
    teamCreate(input: $input) {
      success
      lastSyncId
      team {
        id organizationId parentId
        key name displayName description icon color private timezone
        cyclesEnabled issueEstimationType triageEnabled issueCount
        defaultIssueStateId
        createdAt updatedAt archivedAt
        states { id teamId name color type position description createdAt updatedAt archivedAt }
      }
    }
  }
`;

// ── Sidebar / Favorites ──────────────────────────────────────────────────────

export const FAVORITES_QUERY = `
  query SidebarFavorites {
    favorites {
      id
      userId
      organizationId
      createdAt
      entityType
      entityId
      sortOrder
      entity {
        __typename
        # Sibling fragments on a union must agree on the shape of any field they
        # share a response key for — including nullability. teamId is ID! on
        # Issue/Cycle but ID on CustomView/Document, and name is String! everywhere
        # except Cycle, so the odd ones out are aliased onto their own keys.
        ... on Issue { id identifier title teamId }
        ... on Project { id name icon color slugId }
        ... on Initiative { id name color }
        ... on CustomView { id name customViewTeamId: teamId }
        ... on Cycle { id number cycleName: name teamId }
        ... on Document { id title documentTeamId: teamId }
        ... on Team { id name key icon }
      }
    }
  }
`;

export const FAVORITE_CREATE_MUTATION = `
  mutation FavoriteCreate($input: FavoriteCreateInput!) {
    favoriteCreate(input: $input) {
      success
      lastSyncId
      favorite { id userId organizationId entityType entityId sortOrder createdAt }
    }
  }
`;

export const FAVORITE_DELETE_MUTATION = `
  mutation FavoriteDelete($id: ID!) {
    favoriteDelete(id: $id) {
      success
      lastSyncId
    }
  }
`;

// ── Issues — queries ─────────────────────────────────────────────────────────

export const ISSUE_TEMPLATES_QUERY = `
  query GetIssueTemplates($teamId: ID!) {
    issueTemplates(teamId: $teamId) { id name description templateData isDefault }
  }
`;

export const ISSUE_ACTIVITIES_QUERY = `
  query GetIssueActivities($issueId: ID!, $limit: Int) {
    issueActivities(issueId: $issueId, limit: $limit) {
      id
      field
      oldValue
      newValue
      oldStateName
      newStateName
      createdAt
      actor {
        id
        displayName
        initials
        avatarBgColor: avatarBackgroundColor
      }
    }
  }
`;

export const ISSUE_SUBSCRIPTION_QUERY = `
  query NotificationIsSubscribed($issueId: ID!) {
    notificationIsSubscribed(issueId: $issueId)
  }
`;

export const ISSUE_SUBSCRIBE_MUTATION = `
  mutation NotificationSubscribe($issueId: ID!) {
    notificationSubscribe(issueId: $issueId) { success lastSyncId }
  }
`;

export const ISSUE_UNSUBSCRIBE_MUTATION = `
  mutation NotificationUnsubscribe($issueId: ID!) {
    notificationUnsubscribe(issueId: $issueId) { success lastSyncId }
  }
`;

export const PULL_REQUESTS_QUERY = `
  query IssuePullRequests($issueId: ID!) {
    issue(id: $issueId) {
      pullRequests {
        id prNumber title url state draft headBranch repoFullName authorLogin mergedAt closedAt
      }
    }
  }
`;

// ── Issues — shared field set and core mutations ──────────────────────────────

/** Full issue field set used by IssueCreate / IssueUpdate / IssuesBulkUpdate responses. */
const ISSUE_FIELDS = `
  id identifier number title description priority estimate dueDate startDate
  sortOrder prioritySortOrder trashed
  teamId organizationId stateId assigneeId creatorId parentId
  projectId cycleId projectMilestoneId branchName
  startedAt completedAt canceledAt archivedAt createdAt updatedAt
  snoozedById snoozedUntilAt triagedAt
  labels { id name color }
`;

export const ISSUE_CREATE_MUTATION = `
  mutation IssueCreate($input: IssueCreateInput!) {
    issueCreate(input: $input) {
      success
      lastSyncId
      issue { ${ISSUE_FIELDS} }
    }
  }
`;

export const ISSUE_UPDATE_MUTATION = `
  mutation IssueUpdate($id: ID!, $input: IssueUpdateInput!) {
    issueUpdate(id: $id, input: $input) {
      success
      lastSyncId
      droppedLabelNames
      issue { ${ISSUE_FIELDS} }
    }
  }
`;

export const ISSUES_BULK_UPDATE_MUTATION = `
  mutation IssuesBulkUpdate($ids: [ID!]!, $input: IssueUpdateInput!) {
    issuesBulkUpdate(ids: $ids, input: $input) {
      success
      lastSyncId
      issues { ${ISSUE_FIELDS} }
    }
  }
`;

export const ISSUE_ARCHIVE_MUTATION = `
  mutation IssueArchive($id: ID!) {
    issueArchive(id: $id) {
      success
      lastSyncId
    }
  }
`;

export const ISSUE_UNARCHIVE_MUTATION = `
  mutation IssueUnarchive($id: ID!) {
    issueUnarchive(id: $id) {
      success
      lastSyncId
    }
  }
`;

// ── Comments ─────────────────────────────────────────────────────────────────

const COMMENTS_FRAGMENT = `
  id issueId body bodyData parentId resolvedAt editedAt createdAt updatedAt
  author { id displayName initials avatarBackgroundColor avatarUrl }
  reactions { id emoji userId user { id displayName } }
  replyCount
  replies {
    id issueId body bodyData parentId resolvedAt editedAt createdAt updatedAt
    author { id displayName initials avatarBackgroundColor avatarUrl }
    reactions { id emoji userId user { id displayName } }
    replyCount
    replies { id }
  }
`;

export const GET_COMMENTS_QUERY = `
  query GetComments($issueId: ID!) {
    comments(issueId: $issueId) { ${COMMENTS_FRAGMENT} }
  }
`;

export const COMMENT_CREATE_MUTATION = `
  mutation CommentCreate($input: CommentCreateInput!) {
    commentCreate(input: $input) {
      success lastSyncId
      comment { ${COMMENTS_FRAGMENT} }
    }
  }
`;

export const COMMENT_UPDATE_MUTATION = `
  mutation CommentUpdate($id: ID!, $input: CommentUpdateInput!) {
    commentUpdate(id: $id, input: $input) {
      success
      comment { ${COMMENTS_FRAGMENT} }
    }
  }
`;

export const COMMENT_DELETE_MUTATION = `
  mutation CommentDelete($id: ID!) {
    commentDelete(id: $id) { success }
  }
`;

export const COMMENT_RESOLVE_MUTATION = `
  mutation CommentResolve($id: ID!) {
    commentResolve(id: $id) {
      success
      comment { id resolvedAt }
    }
  }
`;

export const COMMENT_UNRESOLVE_MUTATION = `
  mutation CommentUnresolve($id: ID!) {
    commentUnresolve(id: $id) {
      success
      comment { id resolvedAt }
    }
  }
`;

export const COMMENT_REACTION_ADD_MUTATION = `
  mutation ReactionAdd($commentId: ID!, $emoji: String!) {
    commentReactionAdd(commentId: $commentId, emoji: $emoji) {
      success
      reaction { id emoji userId user { id displayName } }
    }
  }
`;

export const COMMENT_REACTION_REMOVE_MUTATION = `
  mutation ReactionRemove($commentId: ID!, $emoji: String!) {
    commentReactionRemove(commentId: $commentId, emoji: $emoji) { success }
  }
`;

export const CONVERT_TO_SUB_ISSUE_MUTATION = `
  mutation ConvertCommentToSubIssue($input: IssueCreateInput!) {
    issueCreate(input: $input) {
      success lastSyncId
      issue { id title identifier }
    }
  }
`;

// ── Issue Reactions ──────────────────────────────────────────────────────────

export const ISSUE_REACTIONS_QUERY = `
  query IssueReactions($id: ID!) {
    issue(id: $id) {
      id
      reactions { id emoji userId user { id displayName } }
    }
  }
`;

export const ISSUE_REACTION_ADD_MUTATION = `
  mutation IssueReactionAdd($issueId: ID!, $emoji: String!) {
    issueReactionAdd(issueId: $issueId, emoji: $emoji) {
      success
      reaction { id emoji userId user { id displayName } }
    }
  }
`;

export const ISSUE_REACTION_REMOVE_MUTATION = `
  mutation IssueReactionRemove($issueId: ID!, $emoji: String!) {
    issueReactionRemove(issueId: $issueId, emoji: $emoji) { success }
  }
`;

// ── Cycles ────────────────────────────────────────────────────────────────────

/** Every scalar column of a cycle — what the cycle store caches. */
export const CYCLE_FIELDS = `
  id number name description startsAt endsAt completedAt teamId organizationId
  createdAt updatedAt archivedAt
`;

export const CYCLE_CREATE_MUTATION = `
  mutation CycleCreate($input: CycleCreateInput!) {
    cycleCreate(input: $input) {
      success lastSyncId
      cycle { ${CYCLE_FIELDS} }
    }
  }
`;

export const CYCLE_UPDATE_MUTATION = `
  mutation CycleUpdate($id: ID!, $input: CycleUpdateInput!) {
    cycleUpdate(id: $id, input: $input) { success lastSyncId cycle { ${CYCLE_FIELDS} } }
  }
`;

export const CYCLE_ARCHIVE_MUTATION = `
  mutation CycleArchive($id: ID!) {
    cycleArchive(id: $id) { success lastSyncId cycle { ${CYCLE_FIELDS} } }
  }
`;

export const CYCLE_UNARCHIVE_MUTATION = `
  mutation CycleUnarchive($id: ID!) {
    cycleUnarchive(id: $id) { success lastSyncId cycle { ${CYCLE_FIELDS} } }
  }
`;

/** Archived rows are not in the bootstrap; `includeArchived` returns live + archived. */
export const ARCHIVED_CYCLES_QUERY = `
  query ArchivedCycles($teamId: ID!) {
    cycles(teamId: $teamId, includeArchived: true) { ${CYCLE_FIELDS} }
  }
`;

export const CYCLE_DELETE_MUTATION = `
  mutation CycleDelete($id: ID!) {
    cycleDelete(id: $id) { success lastSyncId }
  }
`;

export const CYCLE_ROLLOVER_MUTATION = `
  mutation CycleRollover($cycleId: ID!) {
    cycleRollover(cycleId: $cycleId) { success lastSyncId movedCount nextCycleId }
  }
`;

export const CYCLE_BURNDOWN_QUERY = `
  query CycleBurndown($cycleId: ID!) {
    cycleBurndown(cycleId: $cycleId) { date remaining completed scope }
  }
`;

export const CYCLE_SCOPE_METRICS_QUERY = `
  query CycleScopeMetrics($cycleId: ID!) {
    analyticsCycleScopeMetrics(cycleId: $cycleId) {
      totalCount
      plannedCount
      completedCount
      scopeCreepCount
      scopeCreepPct
      carryoverCount
      carryoverPct
    }
  }
`;

export const CYCLE_VELOCITY_QUERY = `
  query CycleVelocity($teamId: ID!, $cycleCount: Int) {
    cycleVelocity(teamId: $teamId, cycleCount: $cycleCount) {
      averageIssues
      cycles { cycleId cycleNumber completedIssues }
    }
  }
`;

// ── Notifications ─────────────────────────────────────────────────────────────

export const GET_NOTIFICATIONS_QUERY = `
  query GetNotifications($limit: Int) {
    notifications(limit: $limit) {
      id
      type
      read
      readAt
      snoozedUntilAt
      data
      createdAt
      userId
      actorId
      issueId
      organizationId
      updatedAt
    }
  }
`;

export const NOTIFICATION_MARK_READ_MUTATION = `
  mutation NotificationMarkRead($id: ID!) {
    notificationMarkRead(id: $id) {
      success
      lastSyncId
    }
  }
`;

export const NOTIFICATION_MARK_ALL_READ_MUTATION = `
  mutation NotificationMarkAllRead {
    notificationMarkAllRead {
      success
      lastSyncId
    }
  }
`;

export const NOTIFICATION_SNOOZE_MUTATION = `
  mutation NotificationSnooze($id: ID!, $until: DateTime!) {
    notificationSnooze(id: $id, until: $until) {
      success lastSyncId
    }
  }
`;

// ── Projects ──────────────────────────────────────────────────────────────────

export const PROJECT_UPDATE_MUTATION = `
  mutation ProjectUpdate($id: ID!, $input: ProjectUpdateInput!) {
    projectUpdate(id: $id, input: $input) {
      success
      lastSyncId
      project {
        id
        startDate
        targetDate
      }
    }
  }
`;

/**
 * Server-resolved progress for one project.
 *
 * `Project.progress` is a 0..1 fraction and `Project.scope` is the live issue
 * count, both computed from the *full* issue set. Never re-derive either from
 * `issueStore`: that pool holds only the issues this client happens to have,
 * and a guest is scoped to issues they created or are assigned — so one owned
 * issue in a 50-issue project renders as 100%.
 */
export const PROJECT_PROGRESS_QUERY = `
  query ProjectProgress($id: ID!) {
    project(id: $id) {
      id
      progress
      scope
    }
  }
`;

/**
 * Server-resolved progress for one cycle — the `Project` query's counterpart,
 * and the same warning applies: never re-derive it from `issueStore`.
 *
 * `Cycle.progress` counts an issue as done when its state type is `completed`
 * **or** `canceled`, which is why it can differ from a naive
 * `completedAt != null` count taken over the same issues.
 */
export const CYCLE_PROGRESS_QUERY = `
  query CycleProgress($id: ID!) {
    cycle(id: $id) {
      id
      progress
      scope
    }
  }
`;

/**
 * Server-resolved progress for every cycle on a team, in one request.
 *
 * `cycles(teamId:)` is an unpaginated list field and `Cycle.progress`/`scope`
 * are backed by the `cycleProgress` DataLoader, so every cycle in the response
 * is answered by a single batched `getProgressBatch` call — fetch this once
 * for a whole list, never `CYCLE_PROGRESS_QUERY` per row in a loop.
 *
 * Same caveats as the singular query: a guest's local issue pool holds only
 * their own issues, and a canceled issue is done without a `completedAt`, so a
 * client-side count over `issueStore` disagrees with this on both counts.
 */
export const CYCLES_PROGRESS_QUERY = `
  query CyclesProgress($teamId: ID!) {
    cycles(teamId: $teamId) {
      id
      progress
      scope
    }
  }
`;

/**
 * Server-resolved progress for every live project in the org, in one request.
 * `Project.progress`/`scope` are backed by the `projectProgress` DataLoader, so
 * this costs two queries in total no matter how many projects come back —
 * fetch it once for a whole list, never per project in a loop.
 *
 * 200 is the server's `MAX_LIST_LIMIT`; a workspace with more live projects
 * than that renders the overflow with no progress bar at all, which is honest,
 * rather than a number derived from a partial issue set.
 */
export const PROJECTS_PROGRESS_QUERY = `
  query ProjectsProgress {
    projects(first: 200) {
      nodes {
        id
        progress
        scope
      }
    }
  }
`;

export const PROJECT_PROGRESS_HISTORY_QUERY = `
  query ProjectProgressHistory($id: ID!) {
    project(id: $id) {
      id
      progressHistory {
        date
        issueCount
        completedIssueCount
      }
    }
  }
`;

// ── Initiatives ───────────────────────────────────────────────────────────────

export const INITIATIVE_UPDATES_QUERY = `
  query InitiativeUpdates($id: ID!) {
    initiative(id: $id) {
      id
      updates {
        id
        body
        health
        editedAt
        createdAt
        user { id displayName }
      }
    }
  }
`;

export const INITIATIVE_UPDATE_CREATE_MUTATION = `
  mutation InitiativeUpdateCreate($input: InitiativeUpdateCreateInput!) {
    initiativeUpdateCreate(input: $input) {
      success
      initiativeUpdate {
        id body health editedAt createdAt user { id displayName }
      }
    }
  }
`;

export const INITIATIVE_UPDATE_EDIT_MUTATION = `
  mutation InitiativeUpdateEdit($id: ID!, $input: InitiativeUpdateEditInput!) {
    initiativeUpdateUpdate(id: $id, input: $input) {
      success
      initiativeUpdate {
        id body health editedAt createdAt user { id displayName }
      }
    }
  }
`;

// ── User preferences ──────────────────────────────────────────────────────

export const USER_UPDATE_LOCALE_MUTATION = `
  mutation UserUpdateLocale($locale: String!) {
    userUpdateLocale(locale: $locale) {
      success
      user { id locale }
    }
  }
`;

export const USER_UPDATE_PROFILE_MUTATION = `
  mutation UserUpdateProfile($input: UserUpdateProfileInput!) {
    userUpdateProfile(input: $input) {
      success
      lastSyncId
      user { id name displayName initials avatarUrl }
    }
  }
`;

export const USER_UPDATE_ACCENT_MUTATION = `
  mutation UserUpdateAccent($accent: String!) {
    userUpdateAccent(accent: $accent) {
      success
      user { id accent }
    }
  }
`;
