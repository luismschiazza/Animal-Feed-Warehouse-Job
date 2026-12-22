import { Module } from '@nestjs/common';
import { StockTraceController } from './stock-trace.controller';
import { StockTraceService } from './stock-trace.service';

@Module({ controllers: [StockTraceController], providers: [StockTraceService] })
export class StockTraceModule {}
