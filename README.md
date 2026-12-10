# tile chat (`Chatting-App`)

A full-stack, real-time microservices chat application built with **Java 17 / Spring Boot 3.3**, **Spring Cloud Gateway**, **React 18 + Vite**, **PostgreSQL**, **Redis**, **RabbitMQ**, and **S3-compatible object storage**.

**Stack:** Java 17 · Spring Boot 3.3.5 · Spring Cloud Gateway · React 18 · Vite 5 · STOMP/WebSockets · PostgreSQL · Redis · RabbitMQ · SeaweedFS (S3) · Docker · Cloudflare Workers · Render

---

## Live Deployment

- **Frontend (Cloudflare Workers):** https://chatting-app.vedantmaheshwari0528.workers.dev
- **API Gateway (Render):** https://tilechat-api-gateway.onrender.com
- **Backend Microservices (Render):**
  - `tilechat-user-service`: https://tilechat-user-service.onrender.com
  - `tilechat-chat-service`: https://tilechat-chat-service.onrender.com
  - `tilechat-notification-service`: https://tilechat-notification-service.onrender.com
- **Managed Infrastructure:**
  - **Database:** Supabase PostgreSQL (`user_svc`, `chat_svc`, `notification_svc` schemas via Flyway)
  - **Cache & Rate Limiting:** Upstash Redis (TLS)
  - **Message Broker:** CloudAMQP RabbitMQ (TLS, `tilechat.events` exchange + DLX)

---

## Services & Modules

| Module / Service | Port | Responsibility | Owns |
|---|---|---|---|
| **`frontend`** | `5173` / Edge | React 18 + Vite SPA + Cloudflare Worker proxy (`src/worker.js`) | Client state (`chatState.js`), STOMP clients |
| **`backend/api-gateway`** | `8080` | Spring Cloud Gateway, Redis rate limiting (`RateLimitKeys`), WebSocket `Origin` check (`WebSocketOriginFilter`) | Routing & edge rate limits |
| **`backend/user-service`** | `8081` | Registration, login (JWT), profile updates (`@Version`), presigned avatar uploads | `user_svc` schema, `user-snapshots` cache, `outbox_events` |
| **`backend/chat-service`** | `8082` | Direct & group chats, gap-free message `seq`, receipts, message requests, silent blocking, chat deletion, STOMP `/ws` | `chat_svc` schema, `conversation-access-v2` cache, `outbox_events`, `processed_events` |
| **`backend/notification-service`** | `8083` | Consumes `message.created` & `group.members-added`, stores & pushes live notifications over STOMP `/ws-notifications` | `notification_svc` schema, `processed_events`, DLQs |
| **`backend/common`** | — | Shared JWT auth/STOMP config, `OutboxWriter`/`OutboxRelay`, `IdempotentConsumer`, `ObjectStorage` (S3), `ProductionSafetyCheck`, `GlobalExceptionHandler` | Shared libraries |

---

## API & Real-Time Endpoints

All client requests go through the API Gateway (`/api/*`, `/ws`, `/ws-notifications`) using `Authorization: Bearer <jwt>`.

### Authentication & Users (`user-service`)
- `POST /api/auth/register` — Create account (returns JWT + `UserDto`, publishes `user.registered`)
- `POST /api/auth/login` — Authenticate (timing-safe BCrypt check, returns JWT + `UserDto`)
- `GET /api/users/me` — Current user profile
- `PATCH /api/users/me` — Update display name (optimistic lock via `version`, `409` on conflict)
- `POST /api/users/me/avatar/upload-url` — Presigned S3 `PUT` URL (`tmp/{userId}/{uuid}`)
- `PUT /api/users/me/avatar` — Validate magic bytes & promote avatar (`avatars/{userId}/...`)
- `DELETE /api/users/me/avatar` — Remove avatar
- `GET /api/users/search?q=...` — Search users by username or display name

### Conversations, Messages, Receipts & Blocks (`chat-service`)
- `GET /api/conversations` — List visible chats and incoming requests
- `GET /api/conversations/{id}` — Fetch single conversation
- `POST /api/conversations/direct` — Open or resume a 1:1 direct chat
- `POST /api/conversations/group` — Create a group chat (idempotent via `Idempotency-Key` header)
- `POST /api/conversations/{id}/members` — Invite users to a group
- `DELETE /api/conversations/{id}/members/me` — Leave a group
- `POST /api/conversations/{id}/accept` / `reject` — Accept or decline a message request / group invite
- `DELETE /api/conversations/{id}` — Delete direct chat for yourself (`cleared_seq` + `deleted`) or leave group
- `GET /api/conversations/{id}/messages` — Paginated history (`beforeSeq`, `afterSeq`, `limit`)
- `POST /api/conversations/{id}/messages` — Send text or image (`clientMessageId` idempotency)
- `POST /api/conversations/{id}/attachments/upload-url` — Presigned S3 `PUT` URL for image attachments
- `POST /api/conversations/{id}/read` — Mark conversation messages read
- `POST /api/messages/delivered` — Acknowledge message delivery (or sync all when empty)
- `GET /api/blocks`, `PUT /api/blocks/{userId}`, `DELETE /api/blocks/{userId}` — Silent user blocking

### Notifications (`notification-service`)
- `GET /api/notifications?limit=30` — Fetch notifications and unread count
- `POST /api/notifications/read-all` — Mark all notifications read
- `POST /api/notifications/read?conversationId=...` — Mark a conversation's notifications read

### WebSocket / STOMP Destinations
- **`/ws` (`chat-service`)**: `/user/queue/messages`, `/user/queue/receipts`, `/user/queue/conversations`, `/user/queue/users`
- **`/ws-notifications` (`notification-service`)**: `/user/queue/notifications`

---

## Key Engineering Highlights

1. **Gap-Free Ordering & Idempotent Sends:** `MessageService.send()` acquires a pessimistic row lock (`SELECT ... FOR UPDATE`) on `conversations` to increment `last_seq` atomically and enforces uniqueness on `(sender_id, client_message_id)`.
2. **Monotonic Receipts & Deadlock Avoidance:** `ReceiptService` locks `messages` in ascending `id` order and only advances `status_level` forward (`SENT` → `DELIVERED` → `READ`) once all non-suppressed recipients acknowledge.
3. **Transactional Outbox & Idempotent Consumers:** `OutboxWriter` writes events into `outbox_events` in the same DB transaction; `OutboxRelay` polls with `FOR UPDATE SKIP LOCKED` and waits for RabbitMQ publisher confirms. Consumers record `(consumer_name:event_id)` in `processed_events` inside their transaction and route failed messages to DLQs after 4 exponential retries.
4. **Message Requests & Silent Blocking:** New direct chats and group invites start as `PENDING`. Blocked senders are never notified; their messages get `suppressed = true` receipts (staying `SENT` forever and hidden from the blocker even after unblocking).
5. **Presigned S3 Uploads:** Files upload directly from the browser to object storage (`tmp/{userId}/{uuid}`), then `ObjectStorage.promote()` verifies ownership, size (≤ 10 MB), and magic bytes (`png`, `jpg`, `gif`, `webp`) before copying to permanent storage.
6. **Production Safety & Cache Fallback:** `ProductionSafetyCheck` blocks startup under the `prod` profile if dev secrets or wildcard WebSocket origins are present. Redis errors are caught by `RedisCacheConfig` so outages degrade gracefully to Postgres.

---

## Local Development & Testing

### Backend (Unit + Testcontainers Integration Tests)
```bash
cd backend
./mvnw test      # fast unit tests
./mvnw verify    # unit + Testcontainers integration tests (requires Docker)
```

### Frontend
```bash
cd frontend
npm ci
npm test         # Vitest unit tests (chatState & retry logic)
npm run dev      # Vite dev server on :5173 (proxies /api, /ws, /storage)
npm run build    # Production bundle in dist/
```

### Production-Style Docker Stack & E2E
```bash
cp .env.prod.example .env.prod   # fill in real secrets
docker compose -p tilechat-prod -f docker-compose.yml -f docker-compose.prod.yml --env-file .env.prod up -d --build
node scripts/e2e.mjs
./scripts/security-check.sh
```

---

## UML Diagrams

### 0. Component & Deployment Diagram

```mermaid
flowchart LR
    Browser["React 18 SPA (Browser)"]

    subgraph CF["Cloudflare Workers (chatting-app)"]
        Worker["Worker Proxy + Static ASSETS\n(chatting-app.vedantmaheshwari0528.workers.dev)"]
    end

    subgraph Render["Render (Singapore)"]
        GW["tilechat-api-gateway\n(tilechat-api-gateway.onrender.com)"]
        UserSvc["tilechat-user-service"]
        ChatSvc["tilechat-chat-service"]
        NotifSvc["tilechat-notification-service"]
    end

    subgraph CloudInfra["Managed Backing Services"]
        Supabase[("Supabase PostgreSQL\n(user_svc, chat_svc, notification_svc)")]
        Upstash[("Upstash Redis\n(TLS :6379)")]
        CloudAMQP["CloudAMQP RabbitMQ\n(TLS :5671, tilechat.events)"]
    end

    Browser -->|"HTTPS / WSS"| Worker
    Worker -->|"/api/*, /ws, /ws-notifications"| GW

    GW -->|"Rate Limit (TLS)"| Upstash
    GW -->|"/api/auth/**, /api/users/**"| UserSvc
    GW -->|"/api/conversations/**, /api/messages/**, /api/blocks/**, /ws"| ChatSvc
    GW -->|"/api/notifications/**, /ws-notifications"| NotifSvc

    UserSvc -->|"schema: user_svc"| Supabase
    UserSvc -->|"Cache (TLS)"| Upstash
    UserSvc -->|"OutboxRelay: user.*"| CloudAMQP

    ChatSvc -->|"schema: chat_svc"| Supabase
    ChatSvc -->|"Cache (TLS)"| Upstash
    CloudAMQP -->|"chat-service.user-events"| ChatSvc
    ChatSvc -->|"OutboxRelay: message.created, group.members-added"| CloudAMQP

    NotifSvc -->|"schema: notification_svc"| Supabase
    CloudAMQP -->|"notification-service.*"| NotifSvc
```

### 1. Class Diagrams

#### 1.1 `chat-service` (Controllers, Services, Messaging & Realtime)

```mermaid
classDiagram
    class ConversationController {
        +list(me) List~ConversationDto~
        +get(me, id) ConversationDto
        +openDirect(me, req) ConversationDto
        +createGroup(me, idempotencyKey, req) ConversationDto
        +addMembers(me, id, req) ConversationDto
        +leave(me, id) void
        +accept(me, id) ConversationDto
        +reject(me, id) void
        +delete(me, id) void
        +history(me, id, beforeSeq, afterSeq, limit) List~MessageDto~
        +send(me, id, req) MessageDto
        +uploadUrl(me, id, req) PresignedUpload
        +markRead(me, id) void
    }

    class MessageController {
        +delivered(me, req) void
    }

    class BlockController {
        +list(me) List~MemberDto~
        +block(me, userId) void
        +unblock(me, userId) void
    }

    class ConversationService {
        +openDirect(me, otherId) ConversationDto
        +createGroup(me, req, creationKey) ConversationDto
        +addMembers(me, cid, req) ConversationDto
        +accept(me, cid) ConversationDto
        +reject(me, cid) void
        +leave(me, cid) void
        +deleteChat(me, cid) void
    }

    class MessageService {
        +uploadUrl(me, cid, contentType, size) PresignedUpload
        +send(me, cid, req) MessageDto
        +history(me, cid, beforeSeq, afterSeq, limit) List~MessageDto~
    }

    class ReceiptService {
        +markDelivered(me, messageIds) void
        +markRead(me, cid) void
        +markDeliveredIn(me, cid) void
        +recompute(messageIds) void
        +dismissUnread(me, cid) void
    }

    class BlockService {
        +blocked(me) List~MemberDto~
        +block(me, targetId) void
        +unblock(me, targetId) void
    }

    class MembershipGuard {
        +requireVisible(cid, uid) ConversationAccess
        +requireCanRead(cid, uid) ConversationAccess
        +requireAccepted(cid, uid) ConversationAccess
        +isAccepted(cid, uid) boolean
    }

    class MemberCache {
        +get(cid) ConversationAccess
        +evictAfterCommit(cid) void
    }

    class RealtimeDispatcher {
        +onMessage(event) void
        +onReceipts(event) void
        +onConversation(event) void
        +onProfile(event) void
    }

    class ChatEventPublisher {
        +messageCreated(...) void
        +membersAdded(...) void
    }

    class UserEventsListener {
        +onUserEvent(event) void
    }

    ConversationController --> ConversationService
    ConversationController --> MessageService
    ConversationController --> ReceiptService
    MessageController --> ReceiptService
    BlockController --> BlockService

    ConversationService --> MembershipGuard
    ConversationService --> MemberCache
    ConversationService --> ReceiptService
    ConversationService --> ChatEventPublisher

    MessageService --> MembershipGuard
    MessageService --> MemberCache
    MessageService --> ChatEventPublisher
    MessageService --> ObjectStorage

    MembershipGuard --> MemberCache
    ChatEventPublisher --> OutboxWriter
    UserEventsListener --> IdempotentConsumer
```

#### 1.2 `user-service`, `notification-service`, `api-gateway` & `common`

```mermaid
classDiagram
    class AuthController {
        +register(req) AuthResponse
        +login(req) AuthResponse
    }

    class UserController {
        +me(me) UserDto
        +update(me, req) UserDto
        +avatarUploadUrl(me, req) PresignedUpload
        +setAvatar(me, req) UserDto
        +removeAvatar(me) UserDto
        +search(me, q) List~UserDto~
        +get(id) UserDto
    }

    class AuthService {
        +register(req) AuthResponse
        +login(req) AuthResponse
    }

    class UserService {
        +get(id) UserSnapshot
        +search(query, me) List~UserSnapshot~
        +updateProfile(me, req) UserSnapshot
        +avatarUploadUrl(me, contentType, size) PresignedUpload
        +setAvatar(me, uploadKey) UserSnapshot
        +removeAvatar(me) UserSnapshot
    }

    class UserEventPublisher {
        +registered(user) void
        +updated(user) void
    }

    class NotificationController {
        +list(me, limit) NotificationPage
        +readAll(me) void
        +readConversation(me, conversationId) void
    }

    class NotificationService {
        +onMessageCreated(event) void
        +onMembersAdded(event) void
        +list(userId, limit) NotificationPage
        +markAllRead(userId) void
        +markConversationRead(userId, cid) void
    }

    class NotificationFactory {
        +newMessage(event, recipientId) Notification
        +addedToGroup(event, recipientId) Notification
    }

    class NotificationPusher {
        +onCreated(event) void
    }

    class ChatEventsListener {
        +onMessageCreated(event) void
        +onMembersAdded(event) void
    }

    class RateLimitKeys {
        +apiKeyResolver() KeyResolver
        +authKeyResolver() KeyResolver
    }

    class WebSocketOriginFilter {
        +filter(exchange, chain) Mono~Void~
    }

    class JwtService {
        +issue(userId, username) String
        +verify(token) AuthUser
        +verifyHeader(header) AuthUser
    }

    class OutboxWriter {
        +enqueue(routingKey, eventId, event) void
    }

    class OutboxRelay {
        +relay() void
        +cleanup() void
    }

    class IdempotentConsumer {
        +firstTime(consumerName, eventId) boolean
        +cleanup() void
    }

    class ObjectStorage {
        +presignUpload(owner, contentType, size) PresignedUpload
        +promote(uploadKey, owner, destPrefix) String
        +urlFor(key) String
        +deleteQuietly(key) void
    }

    AuthController --> AuthService
    UserController --> UserService
    AuthService --> JwtService
    AuthService --> UserEventPublisher
    UserService --> UserEventPublisher
    UserService --> ObjectStorage
    UserEventPublisher --> OutboxWriter

    NotificationController --> NotificationService
    ChatEventsListener --> IdempotentConsumer
    ChatEventsListener --> NotificationService
    NotificationService --> NotificationFactory
    NotificationService --> ObjectStorage
    NotificationService --> NotificationPusher : publishes Created
```

---

### 2. Sequence Diagrams

#### 2.1 User Registration & Profile Sync

```mermaid
sequenceDiagram
    autonumber
    actor Client as React SPA
    participant GW as api-gateway
    participant UserSvc as user-service
    participant UserDB as user_db
    participant MQ as RabbitMQ (tilechat.events)
    participant ChatSvc as chat-service
    participant ChatDB as chat_db

    Client->>GW: POST /api/auth/register (username, displayName, password)
    GW->>GW: authKeyResolver (rate limit by client IP)
    GW->>UserSvc: Forward request
    UserSvc->>UserDB: INSERT users (lowercase username, BCrypt hash)
    UserSvc->>UserDB: OutboxWriter.enqueue(user.registered) -> INSERT outbox_events
    UserSvc-->>Client: 201 Created (JWT token + UserDto)

    UserSvc->>MQ: OutboxRelay publishes UserProfileEvent (user.registered)
    MQ->>ChatSvc: Deliver to chat-service.user-events
    ChatSvc->>ChatDB: IdempotentConsumer.firstTime() -> INSERT processed_events
    ChatSvc->>ChatDB: UserDirectory.apply() -> UPSERT user_profiles
```

#### 2.2 Send Message, Outbox Relay, Live Notification & Read Receipts

```mermaid
sequenceDiagram
    autonumber
    actor Sender as Sender (React SPA)
    participant GW as api-gateway
    participant Chat as chat-service
    participant DB as chat_db
    participant MQ as RabbitMQ (tilechat.events)
    participant Notif as notification-service
    actor Recip as Recipient (React SPA)

    Sender->>GW: POST /api/conversations/{id}/messages (clientMessageId, content)
    GW->>Chat: Forward with JWT + apiKeyResolver rate limit
    Chat->>DB: BEGIN TX + SELECT ... FOR UPDATE (conversations)
    Chat->>DB: Check duplicate (sender_id, client_message_id) & membership/blocks
    Chat->>DB: INSERT messages (seq = ++lastSeq, status = SENT)
    Chat->>DB: INSERT message_receipts (suppressed=true if blocked)
    Chat->>DB: OutboxWriter.enqueue(message.created) -> INSERT outbox_events
    Chat->>DB: COMMIT TX

    par Post-commit STOMP push
        Chat-->>Sender: 200 OK MessageDto (SENT)
        Chat-->>Recip: STOMP /user/queue/messages (if not suppressed)
    and Async Outbox Relay
        Chat->>DB: OutboxRelay locks batch (FOR UPDATE SKIP LOCKED)
        Chat->>MQ: Publish MessageCreatedEvent (publisher confirm)
        Chat->>DB: Mark outbox_events.published_at
    end

    MQ->>Notif: Deliver MessageCreatedEvent
    Notif->>Notif: IdempotentConsumer.firstTime() + NotificationService.create()
    Notif-->>Recip: STOMP /user/queue/notifications (after commit)

    Recip->>GW: POST /api/conversations/{id}/read
    GW->>Chat: ReceiptService.markRead()
    Chat->>DB: Update message_receipts.read_at + recompute Message.statusLevel -> READ
    Chat-->>Sender: STOMP /user/queue/receipts (status = READ)
```

#### 2.3 Presigned Image Upload & Attachment Flow

```mermaid
sequenceDiagram
    autonumber
    actor Client as React SPA
    participant Chat as chat-service
    participant Nginx as Nginx (/storage/)
    participant S3 as SeaweedFS S3

    Client->>Chat: POST /api/conversations/{id}/attachments/upload-url (contentType, size)
    Chat->>Chat: guard.requireAccepted() + ObjectStorage.presignUpload()
    Chat-->>Client: PresignedUpload (key: tmp/{userId}/{uuid}, uploadUrl, headers)

    Client->>Nginx: PUT /storage/tilechat/tmp/{userId}/{uuid} (image bytes)
    Nginx->>S3: Proxy PUT (Host: storage, Authorization stripped)
    S3-->>Client: 200 OK

    Client->>Chat: POST /api/conversations/{id}/messages (clientMessageId, uploadKey)
    Chat->>S3: headObject + getObject (bytes 0..11)
    Chat->>Chat: ImageTypes.detectExtension() (magic bytes check)
    Chat->>S3: copyObject -> attachments/{convId}/{uuid}.{ext}
    Chat->>Chat: Persist Message (imageKey) in DB TX
    Chat->>S3: AfterCommit deleteQuietly(tmp/{userId}/{uuid})
    Chat-->>Client: 200 OK MessageDto (presigned GET /storage/... imageUrl)
```

---

### 3. Activity Diagrams

#### 3.1 `MessageService.send()` — Idempotency, Image Promotion & Silent Blocking

```mermaid
flowchart TD
    Start((Start)) --> Validate["Validate content or uploadKey present"]
    Validate --> DupPre{"Duplicate (senderId, clientMessageId)?"}
    DupPre -->|Same conversation| ReturnExisting(["Return existing MessageDto"])
    DupPre -->|Different conversation| Conflict409(["Throw 409 Conflict"])
    DupPre -->|Not found| Guard["guard.requireAccepted(conversationId, me)"]

    Guard --> HasImg{"Has uploadKey?"}
    HasImg -->|Yes| Promote["ObjectStorage.promote(): verify owner, <=10MB, magic bytes, copy to attachments/"]
    HasImg -->|No| LockConv["BEGIN TX: Lock Conversation row (FOR UPDATE)"]
    Promote --> LockConv

    LockConv --> DupPost{"Re-check duplicate inside lock?"}
    DupPost -->|Found| CleanupImg1["Delete promoted key if any"] --> ReturnExisting
    DupPost -->|New| CheckType{"Conversation type?"}

    CheckType -->|DIRECT| CheckMeBlocked{"Sender blocked recipient?"}
    CheckMeBlocked -->|Yes| Err403(["Throw 403 Forbidden (Unblock first)"])
    CheckMeBlocked -->|No| CheckSilenced{"Recipient hidden or blocked sender?"}
    CheckSilenced -->|Yes| MarkSilenced["silenced = true (suppress receipt, no push, no notif)"]
    CheckSilenced -->|No| ReopenCheck["If REJECTED -> reopenRequest(); if deleted -> restore()"]

    CheckType -->|GROUP| GroupRecipients["Recipients = ACCEPTED and !hidden members"]

    MarkSilenced --> PersistMsg["Assign seq = ++lastSeq, save Message & MessageReceipts, update Conversation"]
    ReopenCheck --> PersistMsg
    GroupRecipients --> PersistMsg

    PersistMsg --> OutboxCheck{"Any non-suppressed recipients?"}
    OutboxCheck -->|Yes| EnqueueOutbox["OutboxWriter.enqueue(message.created)"]
    OutboxCheck -->|No| CommitTx["COMMIT TX"]
    EnqueueOutbox --> CommitTx

    CommitTx --> PostCommit["AfterCommit: delete tmp uploadKey + STOMP push /user/queue/messages"]
    PostCommit --> End((End))
```

#### 3.2 Frontend Connect, Reconnect & Offline Retry Flow (`ChatApp.jsx`)

```mermaid
flowchart TD
    Start((Start)) --> Connect["Open STOMP /ws and /ws-notifications"]
    Connect --> InitialSync["sync(): GET /api/conversations, /api/blocks, /api/notifications"]
    InitialSync --> AckAll["POST /api/messages/delivered (empty list = sync all)"]
    AckAll --> ActiveCheck{"Active conversation open & not pending group?"}
    ActiveCheck -->|Yes| CatchUp["GET /api/conversations/{id}/messages?afterSeq=maxSeq"]
    ActiveCheck -->|No| RetryFailed
    CatchUp --> VisibleCheck{"Tab visible?"}
    VisibleCheck -->|Yes| MarkRead["Debounced POST /read + clear conversation notifications"]
    VisibleCheck -->|No| RetryFailed["Find local messages with status == FAILED"]
    MarkRead --> RetryFailed

    RetryFailed --> HasFailed{"Any FAILED messages?"}
    HasFailed -->|Yes| Resend["Set status=PENDING and retry send with same clientMessageId"]
    HasFailed -->|No| Listen["Listen on /user/queue/* for live events"]
    Resend --> Listen

    Listen --> Drop{"WebSocket disconnected?"}
    Drop -->|Yes| Backoff["Exponential backoff reconnect (1s..15s)"]
    Backoff --> OnReconnect["onReconnect -> trigger sync()"]
    OnReconnect --> InitialSync
    Drop -->|No| Listen
```
