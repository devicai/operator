import { LinkPolicyService } from '../ingress/link-policy.service';
import { UpdateLinkDto } from '../ingress/access.dto';
import type { SandboxDocument } from '../schemas/sandbox.schema';
import { withCapacityWait } from '../cluster/openstack/demand';
import { IngressService } from '../ingress/ingress.service';
import {
  Controller,
  Patch,
  ConflictException,
  Header,
  Get,
  Post,
  Delete,
  Body,
  Param,
  Query,
  Req,
  Res,
  HttpCode,
  StreamableFile,
  UseInterceptors,
  UploadedFile,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiConsumes, ApiQuery } from '@nestjs/swagger';
import { FileInterceptor } from '@nestjs/platform-express';
import { diskStorage } from 'multer';
import { tmpdir } from 'os';
import { pipeline } from 'node:stream/promises';
import type { Response } from 'express';
import { SandboxesService } from './sandboxes.service';
import { CreateSandboxDto } from './dto/create-sandbox.dto';
import { RunCommandDto } from './dto/run-command.dto';
import { WriteFileDto } from './dto/write-file.dto';
import { StopSandboxDto } from './dto/stop-sandbox.dto';
import { uploadLimits } from '../config/upload-limits';

/**
 * Query strings carry booleans as text; anything but an explicit true/false is
 * "not filtered" so an absent or malformed flag never narrows the listing.
 */
function parseBoolQuery(value?: string): boolean | undefined {
  if (value === undefined || value === '') return undefined;
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  return undefined;
}

@ApiTags('Sandboxes')
@Controller('sandboxes')
export class SandboxesController {
  constructor(
    private readonly service: SandboxesService,
    private readonly ingress: IngressService,
    private readonly policy: LinkPolicyService,
  ) {}

  private async withAccess(doc: SandboxDocument) {
    const [access] = await this.policy.forSandboxes([doc]);
    return { ...doc.toJSON(), ...access };
  }

  @Get()
  @ApiOperation({
    summary: 'List sandboxes',
    description:
      'Sorted by activity (hot-pool claim time, falling back to creation) so a ' +
      'sandbox that just started serving a session leads the list even though ' +
      'its pod was pre-warmed earlier. Pass sortBy=created for raw creation ' +
      'order. Filter by status, source snapshot, and hot-pool origin.',
  })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'offset', required: false, type: Number })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({
    name: 'snapshotId',
    required: false,
    description:
      'Sandboxes originating from this snapshot: linked, plainly restored, or ' +
      'pre-warmed by the hot pool.',
  })
  @ApiQuery({
    name: 'fromHotPool',
    required: false,
    type: Boolean,
    description: 'true → only sandboxes claimed from the hot pool.',
  })
  @ApiQuery({
    name: 'hotReserved',
    required: false,
    type: Boolean,
    description: 'true → only pods still idle in the pool.',
  })
  @ApiQuery({ name: 'browserEnabled', required: false, type: Boolean })
  @ApiQuery({ name: 'sortBy', required: false, enum: ['activity', 'created'] })
  async findAll(
    @Req() req: any,
    @Query('limit') limit?: number,
    @Query('offset') offset?: number,
    @Query('status') status?: string,
    @Query('snapshotId') snapshotId?: string,
    @Query('fromHotPool') fromHotPool?: string,
    @Query('hotReserved') hotReserved?: string,
    @Query('sortBy') sortBy?: 'activity' | 'created',
    @Query('browserEnabled') browserEnabled?: string,
  ) {
    const page = await this.service.findAll(req.extensionScope ?? {}, {
      limit: limit ? Number(limit) : undefined,
      offset: offset ? Number(offset) : undefined,
      status,
      snapshotId,
      fromHotPool: parseBoolQuery(fromHotPool),
      hotReserved: parseBoolQuery(hotReserved),
      browserEnabled: parseBoolQuery(browserEnabled),
      sortBy: sortBy === 'created' ? 'created' : 'activity',
    });
    const policies = await this.policy.forSandboxes(page.data);
    return {
      ...page,
      data: page.data.map((doc, index) => ({
        ...(typeof doc.toJSON === 'function' ? doc.toJSON() : doc),
        ...policies[index],
      })),
    };
  }

  @Get('by-binding/:bindingId')
  @ApiOperation({ summary: 'Get sandbox by binding ID' })
  async findByBinding(@Param('bindingId') bindingId: string, @Req() req: any) {
    const box = await this.service.findByBinding(bindingId, req.extensionScope ?? {});
    return box && this.withAccess(box);
  }

  @Patch(':id/ingress')
  @ApiOperation({ summary: 'Set link access for a running sandbox' })
  async updateIngress(@Param('id') id: string, @Body() dto: UpdateLinkDto, @Req() req: any) {
    const box = await this.service.updateIngress(id, dto.ingressAccess, req.extensionScope ?? {});
    return this.withAccess(box);
  }

  @Post(':id/signed-url')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Issue a temporary HTTPS link for this sandbox' })
  async signedUrl(@Param('id') id: string, @Req() req: any) {
    const doc = await this.service.findById(id, req.extensionScope ?? {});
    const [policy] = await this.policy.forSandboxes([doc]);
    if (!policy.publicUrlRequiresToken) throw new ConflictException('This sandbox is public');
    return this.ingress.signSandbox(doc);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get sandbox by ID' })
  async findById(@Param('id') id: string, @Req() req: any) {
    return this.withAccess(await this.service.findById(id, req.extensionScope ?? {}));
  }

  @Get(':id/status')
  @ApiOperation({ summary: 'Get sandbox status with remaining TTL' })
  getStatus(@Param('id') id: string, @Req() req: any) {
    return this.service.getStatus(id, req.extensionScope ?? {});
  }

  @Post(':id/recover')
  @ApiOperation({
    summary:
      'Resume a preserved disk as an independent sandbox; create a new snapshot to retain its changes',
  })
  async recover(@Param('id') id: string, @Req() req: any) {
    return this.withAccess(await this.service.recover(id, req.extensionScope ?? {}));
  }

  @Post()
  @ApiOperation({ summary: 'Create sandbox' })
  async create(@Body() dto: CreateSandboxDto, @Req() req: any) {
    const sandbox = await withCapacityWait(req, () =>
      this.service.create(dto, req.extensionScope ?? {}),
    );
    return this.withAccess(sandbox);
  }

  @Post('by-binding/:bindingId/command')
  @ApiOperation({ summary: 'Execute command in sandbox resolved by binding ID' })
  async runCommandByBinding(
    @Param('bindingId') bindingId: string,
    @Body() dto: RunCommandDto,
    @Req() req: any,
  ) {
    const scope = req.extensionScope ?? {};
    const sandbox = await this.service.findByBinding(bindingId, scope);
    if (!sandbox) {
      return { error: `No sandbox found for binding ${bindingId}` };
    }
    return this.service.runCommand(sandbox.sandboxId, dto, scope);
  }

  @Post(':id/browser/stream')
  @HttpCode(200)
  async browserStream(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: any,
    @Res() res: Response,
  ) {
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    const stream = await this.service.browserStream(
      id,
      body,
      req.extensionScope ?? {},
      controller.signal,
      req.headers['x-operator-browser-control'],
    );
    if (controller.signal.aborted) {
      stream.destroy();
      return;
    }
    res.set({
      'Content-Type': 'application/x-ndjson',
      'Cache-Control': 'private, no-store, no-transform',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    try {
      await pipeline(stream, res, { signal: controller.signal });
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      controller.abort();
    }
  }

  @Post(':id/browser/control')
  @HttpCode(200)
  browserControl(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: any,
  ) {
    return this.service.browserControl(
      id,
      body,
      req.extensionScope ?? {},
      req.headers['x-operator-browser-control'],
    );
  }

  @Post(':id/browser')
  @HttpCode(200)
  browser(@Param('id') id: string, @Body() body: unknown, @Req() req: any) {
    return this.service.browser(id, body, req.extensionScope ?? {});
  }

  @Post(':id/command')
  @ApiOperation({ summary: 'Execute command in sandbox' })
  runCommand(
    @Param('id') id: string,
    @Body() dto: RunCommandDto,
    @Req() req: any,
  ) {
    return this.service.runCommand(id, dto, req.extensionScope ?? {});
  }

  @Post(':id/stop')
  @ApiOperation({
    summary: 'Stop sandbox',
    description:
      'Persists the linked snapshot (unless save=false) and then tears the ' +
      'container down. Use async=true for snapshots big enough that the ' +
      'capture outlives an HTTP request.',
  })
  stop(
    @Param('id') id: string,
    @Body() dto: StopSandboxDto,
    @Req() req: any,
  ) {
    return this.service.stop(id, req.extensionScope ?? {}, undefined, dto ?? {});
  }

  @Post(':id/extend-ttl')
  @ApiOperation({ summary: 'Extend sandbox TTL' })
  async extendTtl(
    @Param('id') id: string,
    @Body('additionalSeconds') additionalSeconds: number,
    @Req() req: any,
  ) {
    return this.withAccess(await this.service.extendTtl(id, additionalSeconds, req.extensionScope ?? {}));
  }

  @Get(':id/files/list')
  @ApiOperation({
    summary: 'List directory contents (structured)',
    description:
      'Returns the direct children of a directory with type, size and mtime. ' +
      'Defaults to the current working directory when path is omitted.',
  })
  listFiles(
    @Param('id') id: string,
    @Query('path') dirPath: string | undefined,
    @Req() req: any,
  ) {
    return this.service.listFiles(id, dirPath, req.extensionScope ?? {});
  }

  @Get(':id/files/download')
  @ApiOperation({ summary: 'Download a file from the sandbox (binary-safe)' })
  async downloadFile(
    @Param('id') id: string,
    @Query('path') filePath: string,
    @Req() req: any,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    const { stream, filename, sizeBytes } = await this.service.downloadFile(
      id,
      filePath,
      req.extensionScope ?? {},
    );
    const asciiName = filename.replace(/[^\x20-\x7e]+/g, '_').replace(/"/g, "'");
    res.set({
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
      ...(sizeBytes !== undefined
        ? { 'Content-Length': String(sizeBytes) }
        : {}),
    });
    return new StreamableFile(stream);
  }

  @Post(':id/files/upload')
  @ApiOperation({
    summary: 'Upload a file into the sandbox (binary-safe)',
    description:
      "Multipart upload. 'path' is the destination; a trailing slash appends " +
      'the original filename. Writes are confined to the workspace.',
  })
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: diskStorage({ destination: tmpdir() }),
      limits: { fileSize: uploadLimits().maxFileMb * 1024 * 1024 },
    }),
  )
  uploadFile(
    @Param('id') id: string,
    @UploadedFile() file: Express.Multer.File,
    @Body('path') destPath: string | undefined,
    @Req() req: any,
  ) {
    return this.service.uploadFile(
      id,
      destPath ?? '',
      file,
      req.extensionScope ?? {},
    );
  }

  @Get(':id/files')
  @ApiOperation({ summary: 'Read file from sandbox' })
  readFile(
    @Param('id') id: string,
    @Query('path') filePath: string,
    @Req() req: any,
  ) {
    return this.service.readFile(id, filePath, req.extensionScope ?? {});
  }

  @Post(':id/files')
  @ApiOperation({ summary: 'Write file to sandbox' })
  writeFile(
    @Param('id') id: string,
    @Body() dto: WriteFileDto,
    @Req() req: any,
  ) {
    return this.service.writeFile(id, dto.path, dto.content, req.extensionScope ?? {});
  }

  @Delete(':id')
  @HttpCode(204)
  @ApiOperation({ summary: 'Destroy sandbox' })
  @ApiQuery({
    name: 'force',
    required: false,
    description:
      'Destroy even while a snapshot save is capturing this sandbox (kills it).',
  })
  destroy(
    @Param('id') id: string,
    @Req() req: any,
    @Query('force') force?: string,
  ) {
    return this.service.destroy(id, req.extensionScope ?? {}, {
      force: force === 'true',
    });
  }
}
