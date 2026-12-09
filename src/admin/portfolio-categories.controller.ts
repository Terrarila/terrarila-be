import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Inject,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiHeader,
  ApiProperty,
  ApiPropertyOptional,
  ApiTags,
  PartialType,
} from '@nestjs/swagger';
import {
  IsInt,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
} from 'class-validator';
import { SessionGuard } from '../auth/session.guard.js';
import type { AuthenticatedRequest } from '../auth/session.guard.js';
import { AdminGuard } from './admin.guard.js';
import { parseRevision } from '../common/pagination.js';
import { PortfolioCategoriesService } from '../catalog/portfolio-categories.service.js';
export class PortfolioCategoryDto {
  @ApiProperty() @IsString() @Matches(/\S/) @MinLength(1) @MaxLength(120) name!: string;
  @ApiProperty() @Matches(/^[a-z0-9][a-z0-9-]{0,119}$/) slug!: string;
  @ApiPropertyOptional()
  @ValidateIf((_object, value: unknown) => value !== undefined)
  @IsInt()
  @Min(0)
  @Max(10000)
  sortOrder?: number;
}
class PortfolioCategoryPatchDto extends PartialType(PortfolioCategoryDto, {
  skipNullProperties: false,
}) {}
@ApiTags('Admin Portfolio categories')
@ApiBearerAuth()
@UseGuards(SessionGuard, AdminGuard)
@Controller('v1/admin/portfolio-categories')
export class AdminPortfolioCategoriesController {
  constructor(
    @Inject(PortfolioCategoriesService) private readonly categories: PortfolioCategoriesService,
  ) {}
  @Get() list() {
    return this.categories.list();
  }
  @Post() create(@Body() input: PortfolioCategoryDto, @Req() req: AuthenticatedRequest) {
    return this.categories.create(input, req.user.id);
  }
  @Patch(':id') @ApiHeader({ name: 'If-Match', required: true }) update(
    @Param('id', ParseUUIDPipe) id: string,
    @Headers('if-match') revision: string | undefined,
    @Body() input: PortfolioCategoryPatchDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.categories.change(id, parseRevision(revision), input, req.user.id);
  }
  @Delete(':id') @ApiHeader({ name: 'If-Match', required: true }) remove(
    @Param('id', ParseUUIDPipe) id: string,
    @Headers('if-match') revision: string | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.categories.change(id, parseRevision(revision), null, req.user.id);
  }
}
