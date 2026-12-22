import { Module } from '@nestjs/common';
import { StockTraceLabMail } from './stock-trace-lab-mail';
import { StockTraceController } from './stock-trace.controller';
import { StockTraceService } from './stock-trace.service';

@Module({ controllers: [StockTraceController], providers: [StockTraceService, StockTraceLabMail] })
export class StockTraceModule {}
