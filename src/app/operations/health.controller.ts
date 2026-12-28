import {
  ArgumentsHost,
  Catch,
  Controller,
  ExceptionFilter,
  Get,
  Header,
  Logger,
  UseFilters,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { Response } from 'express';
import { AuditContext } from '@/common/audit/audit-context.service';
import { Public } from '@/common/authorization/policy.decorators';
import { OperationsService } from './operations.service';

// Only an expected negative probe bypasses persistence. Unexpected errors still go global.
class NotReady extends Error {}

@Catch(NotReady)
class NotReadyFilter implements ExceptionFilter<NotReady> {
  private readonly logger = new Logger(NotReadyFilter.name);

  constructor(private readonly context: AuditContext) {}

  catch(_error: NotReady, host: ArgumentsHost) {
    const response = host.switchToHttp().getResponse<Response>();
    const { requestId } = this.context.get();
    this.logger.warn(JSON.stringify({ event: 'readiness_unavailable', status: 503, requestId }));
    if (response.destroyed || response.headersSent) return;
    response
      .set({ 'Cache-Control': 'no-store', 'X-Request-Id': requestId })
      .status(503)
      .json({ statusCode: 503, message: 'Security service unavailable' });
  }
}

@Public()
@ApiExcludeController()
@Controller('health')
export class HealthController {
  constructor(private readonly operations: OperationsService) {}

  @Get('live')
  @Header('Cache-Control', 'no-store')
  live() {
    return { status: 'ok' };
  }

  @Get('ready')
  @UseFilters(NotReadyFilter)
  @Header('Cache-Control', 'no-store')
  async ready() {
    if (!(await this.operations.ready())) throw new NotReady();
    return { status: 'ok' };
  }
}
