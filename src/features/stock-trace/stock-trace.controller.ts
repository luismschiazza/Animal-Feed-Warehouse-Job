import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  Param,
  Post,
  Request,
} from '@nestjs/common';
import { RequirePolicies } from '@/common/authorization/policy.decorators';
import { PolicyAction, PolicyResource, PolicySubject } from '@/common/authorization/policy.types';
import { StockTraceService } from './stock-trace.service';

const { CREATE, LIST } = PolicyAction;
const { STOCK_TRACE_RECEIPT, STOCK_TRACE_REVIEW, STOCK_TRACE_EXPIRY_ZONE } = PolicyResource;
type Context = { user: PolicySubject };

@Controller('stock-trace')
export class StockTraceController {
  constructor(private readonly trace: StockTraceService) {}

  @Post('expiry-zone')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @RequirePolicies({ resource: STOCK_TRACE_EXPIRY_ZONE, action: CREATE })
  configureExpiryZone(@Request() req: Context, @Body() body: unknown) {
    return this.trace.configureExpiryZone(req.user, body);
  }

  @Post('receipts')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @RequirePolicies({ resource: STOCK_TRACE_RECEIPT, action: CREATE })
  receive(
    @Request() req: Context,
    @Body() body: unknown,
    @Headers('idempotency-key') key: unknown,
  ) {
    return this.trace.receive(req.user, body, key);
  }

  @Post('receipts/:id/regularize')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @RequirePolicies({ resource: STOCK_TRACE_REVIEW, action: CREATE })
  regularize(
    @Request() req: Context,
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers('idempotency-key') key: unknown,
  ) {
    return this.trace.regularize(req.user, id, body, key);
  }

  @Get('receipts/:id')
  @Header('Cache-Control', 'no-store')
  @RequirePolicies({ resource: STOCK_TRACE_REVIEW, action: LIST })
  inspect(@Request() req: Context, @Param('id') id: string) {
    return this.trace.inspect(req.user, id);
  }

  @Post('notices/:id/submit-lab')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @RequirePolicies({ resource: STOCK_TRACE_REVIEW, action: CREATE })
  submitLab(@Request() req: Context, @Param('id') id: string) {
    return this.trace.submitLab(req.user, id);
  }

  @Post('notices/:id/simulate')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @RequirePolicies({ resource: STOCK_TRACE_REVIEW, action: CREATE })
  simulate(
    @Request() req: Context,
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers('idempotency-key') key: unknown,
  ) {
    return this.trace.simulate(req.user, id, body, key);
  }
}
