# Amazon Chime SDK Meeting Recording Container

A headless browser-based recording bot for Amazon Chime SDK meetings, designed to run as an on-demand ECS/Fargate task.

> **Important:** This solution is specifically designed to provide meeting recording capabilities for **AWS GovCloud** environments where the native [Amazon Chime SDK Media Pipelines](https://aws.amazon.com/chime/chime-sdk/features/) service is currently not available. For standard commercial regions, using managed Media Pipelines is the strongly recommended approach.

The container joins a Chime SDK meeting as a participant via a headless Firefox browser, captures the rendered audio/video using FFmpeg, and streams the recording as an MP4 to S3.

## Architecture

```
ECS/Fargate Task
├── Firefox (headless, kiosk mode) → joins meeting URL via WebRTC
├── Xvfb (virtual display) → renders meeting UI at 1280x720
├── PulseAudio (virtual sink) → captures browser audio
├── FFmpeg → captures display + audio → H.264/AAC MP4 stream
└── Node.js → streams MP4 to S3 via multipart upload
```

## Prerequisites

- Docker installed locally (for building)
- AWS CLI configured for your GovCloud region
- An ECR repository to push the image
- An ECS/Fargate cluster with tasks running in a subnet that has:
  - **NAT Gateway** route for Chime signaling/media egress
  - **S3 VPC Gateway Endpoint** for recording uploads
  - **CloudWatch Logs VPC Interface Endpoint** for logging
  - **ECR VPC Interface Endpoints** (`ecr.api`, `ecr.dkr`) for image pull

## Build and Push

```bash
# Set your ECR repository URI
export ECR_REPO_URI=<account-id>.dkr.ecr.<region>.amazonaws.com/<repo-name>

# Build and push
make build_upload ECR_REPO_URI=$ECR_REPO_URI
```

## Task Definition

Register the task definition (edit placeholders in the file first):

```bash
aws ecs register-task-definition \
  --cli-input-json file://recording/task-definition.json \
  --region <your-govcloud-region>
```

Key settings in the task definition:
- **CPU**: 4096 (4 vCPU) — FFmpeg x264 encoding needs ~2-3 cores
- **Memory**: 8192 MB — Firefox + FFmpeg + Node.js
- **sharedMemorySize**: 2048 MB — **critical**, Firefox crashes without this

## Triggering Recording from Your App (e.g. AWS Lambda)

Start a recording by invoking `ecs:RunTask` (e.g., from an AWS Lambda function triggered when your backend receives a Meeting Start event). Pass the meeting URL and Meeting ID as overrides:

```typescript
import { ECSClient, RunTaskCommand, StopTaskCommand } from "@aws-sdk/client-ecs";

const ecs = new ECSClient({ region: "us-gov-west-1" });

// Start recording
async function startRecording(meetingId: string, meetingUrl: string): Promise<string> {
  const result = await ecs.send(new RunTaskCommand({
    cluster: "your-cluster-name",
    taskDefinition: "chime-recording-task",
    launchType: "FARGATE",
    networkConfiguration: {
      awsvpcConfiguration: {
        subnets: ["subnet-xxx"],
        securityGroups: ["sg-xxx"],
        assignPublicIp: "DISABLED"
      }
    },
    overrides: {
      containerOverrides: [{
        name: "recording-container",
        environment: [
          { name: "MEETING_URL", value: meetingUrl },
          { name: "MEETING_ID", value: meetingId }
        ]
      }]
    }
  }));
  return result.tasks?.[0]?.taskArn ?? "";
}

// Stop recording
async function stopRecording(taskArn: string): Promise<void> {
  await ecs.send(new StopTaskCommand({
    cluster: "your-cluster-name",
    task: taskArn
  }));
}
```

Recordings are saved to S3 in a specific meeting ID subfolder with a fixed filename: `s3://<bucket>/<MEETING_ID>/recording.mp4`

## Event-Driven Recording via SQS

Instead of manually calling start/stop, use Chime meeting lifecycle events routed through EventBridge to SQS to automatically manage recordings.

### Event Flow

```
Chime SDK Meeting
  → EventBridge Rule (chime:MeetingStarted / chime:MeetingEnded)
    → SQS Queue
      → Your Fargate App (consumer)
        → ecs:RunTask / ecs:StopTask
```

### EventBridge Rule (CloudFormation)

```yaml
ChimeMeetingEventsRule:
  Type: AWS::Events::Rule
  Properties:
    EventPattern:
      source:
        - aws.chime
      detail-type:
        - "Chime Meeting State Change"
      detail:
        eventType:
          - "chime:MeetingStarted"
          - "chime:MeetingEnded"
    Targets:
      - Arn: !GetAtt ChimeRecordingQueue.Arn
        Id: ChimeRecordingQueueTarget

ChimeRecordingQueue:
  Type: AWS::SQS::Queue
  Properties:
    QueueName: chime-recording-events
    VisibilityTimeout: 60
    MessageRetentionPeriod: 3600

ChimeRecordingQueuePolicy:
  Type: AWS::SQS::QueuePolicy
  Properties:
    Queues:
      - !Ref ChimeRecordingQueue
    PolicyDocument:
      Statement:
        - Effect: Allow
          Principal:
            Service: events.amazonaws.com
          Action: sqs:SendMessage
          Resource: !GetAtt ChimeRecordingQueue.Arn
          Condition:
            ArnEquals:
              aws:SourceArn: !GetAtt ChimeMeetingEventsRule.Arn
```

### SQS Consumer (TypeScript)

```typescript
import { SQSClient, ReceiveMessageCommand, DeleteMessageCommand } from "@aws-sdk/client-sqs";
import { ECSClient, RunTaskCommand, StopTaskCommand } from "@aws-sdk/client-ecs";

const sqs = new SQSClient({ region: "us-gov-west-1" });
const ecs = new ECSClient({ region: "us-gov-west-1" });

const QUEUE_URL = process.env.CHIME_RECORDING_QUEUE_URL!;
const CLUSTER = process.env.ECS_CLUSTER!;
const TASK_DEFINITION = "chime-recording-task";
const SUBNETS = process.env.RECORDING_SUBNETS!.split(",");
const SECURITY_GROUPS = process.env.RECORDING_SECURITY_GROUPS!.split(",");

// Track active recordings: meetingId -> taskArn
const activeRecordings = new Map<string, string>();

interface ChimeMeetingEvent {
  source: string;
  "detail-type": string;
  detail: {
    eventType: string;
    meetingId: string;
    externalMeetingId?: string;
  };
}

async function pollQueue(): Promise<void> {
  while (true) {
    const response = await sqs.send(new ReceiveMessageCommand({
      QueueUrl: QUEUE_URL,
      MaxNumberOfMessages: 10,
      WaitTimeSeconds: 20
    }));

    for (const message of response.Messages ?? []) {
      try {
        const event: ChimeMeetingEvent = JSON.parse(message.Body!);
        await handleEvent(event);
      } catch (err) {
        console.error("[recording consumer] failed to process message:", err);
      }

      await sqs.send(new DeleteMessageCommand({
        QueueUrl: QUEUE_URL,
        ReceiptHandle: message.ReceiptHandle!
      }));
    }
  }
}

async function handleEvent(event: ChimeMeetingEvent): Promise<void> {
  const { eventType, meetingId } = event.detail;

  switch (eventType) {
    case "chime:MeetingStarted": {
      console.log(`[recording consumer] meeting started: ${meetingId}`);
      // Build the meeting URL that the recording bot will join.
      // This should point to your frontend's meeting page.
      const meetingUrl = `https://<your-internal-frontend>/meeting?m=${meetingId}&record=true`;

      const result = await ecs.send(new RunTaskCommand({
        cluster: CLUSTER,
        taskDefinition: TASK_DEFINITION,
        launchType: "FARGATE",
        networkConfiguration: {
          awsvpcConfiguration: {
            subnets: SUBNETS,
            securityGroups: SECURITY_GROUPS,
            assignPublicIp: "DISABLED"
          }
        },
        overrides: {
          containerOverrides: [{
            name: "recording-container",
            environment: [
              { name: "MEETING_URL", value: meetingUrl },
              { name: "MEETING_ID", value: meetingId }
            ]
          }]
        }
      }));

      const taskArn = result.tasks?.[0]?.taskArn;
      if (taskArn) {
        activeRecordings.set(meetingId, taskArn);
        console.log(`[recording consumer] started recording task: ${taskArn}`);
      }
      break;
    }

    case "chime:MeetingEnded": {
      console.log(`[recording consumer] meeting ended: ${meetingId}`);
      const taskArn = activeRecordings.get(meetingId);
      if (taskArn) {
        await ecs.send(new StopTaskCommand({
          cluster: CLUSTER,
          task: taskArn
        }));
        activeRecordings.delete(meetingId);
        console.log(`[recording consumer] stopped recording task: ${taskArn}`);
      }
      break;
    }
  }
}

pollQueue().catch(console.error);
```

> **Note:** The `activeRecordings` map above is in-memory. For production, persist the `meetingId → taskArn` mapping in your database so it survives process restarts.

### Meeting URL Construction

The `MEETING_URL` passed to the recording container must be a URL that:
1. Is reachable from the recording container's subnet (internal/VPC traffic)
2. Loads your Chime SDK meeting frontend
3. Automatically joins the meeting without user interaction

Since your frontend is a separate deployment in the same VPC, the URL will typically be an internal ALB/service discovery address, not a public URL.

## IAM Permissions

### ECS Task Execution Role
Required to pull the image and write logs:
```json
{
  "Effect": "Allow",
  "Action": [
    "ecr:GetAuthorizationToken",
    "ecr:BatchGetImage",
    "ecr:BatchCheckLayerAvailability",
    "ecr:GetDownloadUrlForLayer",
    "logs:CreateLogStream",
    "logs:PutLogEvents"
  ],
  "Resource": "*"
}
```

### ECS Task Role
Required at container runtime to upload recordings:
```json
{
  "Effect": "Allow",
  "Action": [
    "s3:PutObject",
    "s3:AbortMultipartUpload",
    "s3:ListMultipartUploadParts"
  ],
  "Resource": "arn:aws-us-gov:s3:::<recording-bucket>/*"
}
```

### Your App's Task Role (the service that consumes SQS and triggers recordings)
```json
{
  "Effect": "Allow",
  "Action": [
    "sqs:ReceiveMessage",
    "sqs:DeleteMessage",
    "sqs:GetQueueAttributes",
    "sqs:GetQueueUrl"
  ],
  "Resource": "arn:aws-us-gov:sqs:<region>:<account>:chime-recording-events"
},
{
  "Effect": "Allow",
  "Action": ["ecs:RunTask", "ecs:StopTask", "ecs:DescribeTasks"],
  "Resource": [
    "arn:aws-us-gov:ecs:<region>:<account>:task-definition/chime-recording-task*",
    "arn:aws-us-gov:ecs:<region>:<account>:task/<cluster>/*"
  ]
},
{
  "Effect": "Allow",
  "Action": "iam:PassRole",
  "Resource": [
    "arn:aws-us-gov:iam::<account>:role/<RecordingTaskRole>",
    "arn:aws-us-gov:iam::<account>:role/<RecordingTaskExecutionRole>"
  ]
}
```

## GovCloud Egress Requirements

The recording container requires outbound internet access **only** for Chime SDK connectivity. All other AWS service access should use VPC endpoints.

### Required Egress (for security approval)

| Destination | Protocol | Port | Purpose |
|---|---|---|---|
| Chime signaling (`*.chime.aws`) | TCP | 443 | WebSocket signaling to join meeting |
| Chime TURN relay (AWS Chime CIDRs) | TCP | 443 | Media relay fallback (audio/video) |
| Chime TURN relay (AWS Chime CIDRs) | UDP | 3478 | Media relay (preferred, lower latency) |

### NOT Required (use VPC Endpoints instead)

| Service | Endpoint Type |
|---|---|
| S3 | Gateway Endpoint |
| ECR (`ecr.api`, `ecr.dkr`) | Interface Endpoint |
| CloudWatch Logs | Interface Endpoint |
| SQS | Interface Endpoint |
| EventBridge | Interface Endpoint |

### Obtaining Chime CIDR Ranges

```bash
curl -s https://ip-ranges.amazonaws.com/ip-ranges.json | \
  jq '[.prefixes[] | select(.service == "CHIME_MEETINGS" or .service == "CHIME_VOICECONNECTOR")]'
```

## Configuration

Environment variables passed to the container:

| Variable | Required | Default | Description |
|---|---|---|---|
| `MEETING_URL` | Yes | — | Full URL of the Chime meeting page to join |
| `MEETING_ID` | Yes | — | Unique identifier for the meeting, used to construct the S3 folder path (`<MEETING_ID>/recording.mp4`) |
| `RECORDING_ARTIFACTS_BUCKET` | Yes | — | S3 bucket name for recording output |
| `RECORDING_SCREEN_WIDTH` | No | 1280 | Capture width in pixels |
| `RECORDING_SCREEN_HEIGHT` | No | 720 | Capture height in pixels |

## License

This project is licensed under the Apache-2.0 License.
