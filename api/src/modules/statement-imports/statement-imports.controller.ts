import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { ApiBearerAuth, ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { ActiveUserId } from 'src/shared/decorators/ActiveUserId';
import { extractAuditContext } from 'src/shared/http/request-context';
import {
  CommitStatementImportDto,
  PaginationQueryDto,
  UpdateStatementImportItemDto,
} from './dto/statement-imports.dto';
import { StatementImportsService } from './statement-imports.service';

@ApiTags('Statement Imports')
@ApiBearerAuth()
@Controller('imports/statements')
export class StatementImportsController {
  constructor(private readonly statementImportsService: StatementImportsService) {}

  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'Upload an OFX or CSV bank statement for asynchronous processing' })
  upload(
    @ActiveUserId() userId: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.statementImportsService.uploadStatement(userId, req, res);
  }

  @Get()
  @ApiOperation({ summary: 'List statement import batches for the authenticated user' })
  list(@ActiveUserId() userId: string, @Query() query: PaginationQueryDto) {
    return this.statementImportsService.listBatches(userId, query);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get statement import batch summary and paginated items' })
  detail(
    @ActiveUserId() userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: PaginationQueryDto,
  ) {
    return this.statementImportsService.getBatchDetail(userId, id, query);
  }

  @Patch(':id/items/:itemId')
  @ApiOperation({ summary: 'Update a reviewable statement import item' })
  updateItem(
    @ActiveUserId() userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Body() body: UpdateStatementImportItemDto,
  ) {
    return this.statementImportsService.updateItem(userId, id, itemId, body);
  }

  @Post(':id/commit')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Confirm and import reviewed statement items atomically' })
  commit(
    @ActiveUserId() userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: CommitStatementImportDto,
    @Req() req: Request,
  ) {
    return this.statementImportsService.commitBatch(userId, id, body, extractAuditContext(req));
  }
}
