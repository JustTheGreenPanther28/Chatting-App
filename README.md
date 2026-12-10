# Messaging System — Spring Boot Microservices

A chat backend with two microservices, Redis caching, RabbitMQ event queue and explicit concurrency control.

**Stack:** Java 17 · Spring Boot 3.3 · PostgreSQL 16 · Redis 7 · RabbitMQ 3 · Docker Compose

## Architecture

```mermaid
flowchart LR
    C[Client] -->|REST| MS[Message Service :8081]
    MS -->|cache-aside| R[(Redis)]
    MS -->|messages + outbox, 1 transaction| PG1[(message_db)]
    MS -->|outbox poller publishes| X{{chat.events exchange}}
    X -->|message.created| Q[notification.message-created]
    Q --> NS[Notification Service :8082]
    NS -->|failure| RQ[retry queue, 5s TTL] --> Q
    NS -->|3 failures| DLQ[dead-letter queue]
    NS --> PG2[(notification_db)]
```

| Service | Responsibility | Owns |
|---|---|---|
| **message-service** | Conversations, message CRUD, ordering, caching, publishing events | `message_db`, Redis cache |
| **notification-service** | Consumes `message.created`, notifies every recipient, retry/DLQ | `notification_db`, its queues |

The services never call each other and never share a database. They communicate only through events.

## Run

```bash
docker compose up --build
./scripts/concurrency-test.sh        # needs curl + jq
```

- Message Service: http://localhost:8081
- Notification Service: http://localhost:8082
- RabbitMQ UI: http://localhost:15672 (app / app)

## API

Auth is out of scope. The caller is identified by the `X-User-Id` header (in production this would come from a JWT checked at the gateway).

```bash
# Create a conversation (creator is added automatically)
curl -X POST localhost:8081/conversations -H "X-User-Id: 1" -H "Content-Type: application/json" \
     -d '{"name":"team","memberIds":[2,3]}'

# Send a message (Idempotency-Key is optional; a retry with the same key won't duplicate)
curl -X POST localhost:8081/conversations/1/messages -H "X-User-Id: 1" \
     -H "Idempotency-Key: 7f3c..." -H "Content-Type: application/json" -d '{"content":"hi"}'

# Latest 50 messages (served from Redis when cached)
curl localhost:8081/conversations/1/messages -H "X-User-Id: 2"

# Older page
curl "localhost:8081/conversations/1/messages?beforeSeq=51&limit=50" -H "X-User-Id: 2"

# Edit (send the version you last saw; 409 if someone changed it first)
curl -X PATCH localhost:8081/messages/1 -H "X-User-Id: 1" -H "Content-Type: application/json" \
     -d '{"content":"hi (edited)","version":0}'

# Delete (soft delete)
curl -X DELETE localhost:8081/messages/1 -H "X-User-Id: 1"

# Notifications for a user
curl "localhost:8082/notifications?userId=2"
```

## Design decisions

### 1. Concurrency: message ordering (pessimistic lock)
Every message gets a per-conversation `seq`. On send we run
`UPDATE conversations SET last_seq = last_seq + 1 WHERE id = ? RETURNING last_seq`
inside the same transaction as the insert. The UPDATE takes a **row lock**, so concurrent senders to the same conversation are serialised, and the result is strictly ordered seq numbers with no gaps or duplicates. Different conversations lock different rows, so they don't block each other.

*Why not Redis `INCR`?* It is fast, but the counter and the insert would live in two systems. If the insert fails after `INCR`, you get a gap. If Redis loses data, the counter resets and you get duplicates. Keeping it in the DB transaction makes it atomic. The trade-off is that one very hot conversation is limited by row-lock throughput, and at that scale you would shard by conversation.

### 2. Concurrency: duplicate sends (idempotency)
Clients send an `Idempotency-Key`. A unique constraint on `(conversation_id, sender_id, idempotency_key)` plus `INSERT ... ON CONFLICT DO NOTHING` guarantees one row even when retries arrive at the same time. The losing transaction rolls back, which also releases the seq it reserved.

### 3. Concurrency: edits (optimistic lock)
Edits are rare, so we don't lock. Each row has a `version`. `UPDATE ... WHERE id = ? AND version = ?` affects 0 rows if someone else edited first, and the API returns **409 Conflict**.

### 4. Caching (cache-aside)
- Only the latest page of 50 is cached, because that's what every client loads when a chat opens.
- On write, the cache is **evicted after the transaction commits**. If we evicted before commit, a concurrent reader could re-cache the old data.
- A 5-minute TTL is a safety net for any missed eviction.
- **Redis down means reads go to Postgres.** All Redis errors are caught and timeouts are 500 ms, so a cache outage makes the app slower, not broken.

### 5. Reliable events (transactional outbox)
Saving to Postgres and publishing to RabbitMQ can't be committed atomically. So the event is written to an `outbox_events` table **in the same transaction** as the message. A scheduled poller publishes pending rows, waits for the broker's **publisher confirm**, then marks them published.
- `FOR UPDATE SKIP LOCKED` lets several instances poll at once without double-publishing.
- The guarantee is **at-least-once**: a crash between publish and mark can re-send.

### 6. Consumer: idempotency, retry, DLQ
- Unique `(message_id, recipient_id)` means a duplicate delivery can never create two notifications.
- On failure: retry queue with a 5 s TTL, which dead-letters back to the main queue. After 3 attempts the message goes to the **DLQ** for inspection. Bad JSON goes straight to the DLQ.
- To try it: `SIMULATE_FAILURE_RATE=0.7` on notification-service, then watch the queues in the RabbitMQ UI.

## Try the failure scenarios

```bash
docker compose stop redis      # reads still work (from Postgres), logs show fallback
docker compose stop rabbitmq   # sends still succeed; events wait in outbox_events
docker compose start rabbitmq  # pending events are published automatically
```

## Known limitations / next steps
- No auth (header-based user id).
- On the very first startup, if message-service publishes before notification-service has declared its queue, those events are unroutable. A fix would be to declare the queue from infra/IaC, or to use publisher returns with `mandatory`.
- No WebSocket push: clients poll. Next step would be a gateway with WebSockets fed by the same events.
- Outbox rows are never cleaned up, so a cleanup job would delete published rows older than N days.
"# Message-Queue-Simulator" 
"# Chat-Application" 
"# Chatting-App" 

---

## Live Deployment

- **Frontend (Cloudflare Workers):** https://chatting-app.vedantmaheshwari0528.workers.dev
- **API Gateway (Render):** https://tilechat-api-gateway.onrender.com
- **Microservices (Render):** `tilechat-user-service`, `tilechat-chat-service`, `tilechat-notification-service`
- **Backing Infrastructure:** Supabase PostgreSQL (`user_svc`, `chat_svc`, `notification_svc` schemas), Upstash Redis (TLS), CloudAMQP RabbitMQ (TLS)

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
