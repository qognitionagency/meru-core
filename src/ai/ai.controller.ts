import {
  Controller,
  Post,
  Get,
  Body,
  UseGuards,
  Request,
  Query,
  UseInterceptors,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
  ApiQuery,
} from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { AiService } from './ai.service';
import { PolicyGuard } from '../iam/guards/policy.guard';
import { Roles } from '../iam/decorators/roles.decorator';
import { PlatformRole } from '../iam/enums/platform-role.enum';
import { CitationEnforcementInterceptor } from './interceptors/citation-enforcement.interceptor';
import type { AiRequest } from './ai.service';
import type { AuthenticatedRequest } from '../orchestration/authenticated-request.interface';
import { AiPrompt, PromptCategory } from './entities/ai-prompt.entity';
import { VerticalType } from '../iam/enums/vertical.enum';
import {
  AnalyzeEntityDto,
  CreateEmbeddingDto,
  ExecutePromptDto,
  UpsertPromptDto,
} from './dto/ai-request.dto';

interface AnalyzeEntityBody {
  vertical?: VerticalType;
  [key: string]: unknown;
}

// CLAUDE.md §6.3: ALL AI responses are citation-enforced.
// CitationEnforcementInterceptor replaces any response that lacks sources[]
// with the standard "no verified source" fallback.
@Controller('ai')
@ApiTags('ai')
@UseInterceptors(CitationEnforcementInterceptor)
export class AiController {
  constructor(private aiService: AiService) {}

  @Post('execute')
  @UseGuards(AuthGuard('jwt'), PolicyGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Execute an AI prompt' })
  @ApiResponse({ status: 200, description: 'AI response' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  async execute(
    @Request() req: AuthenticatedRequest,
    @Body() aiRequest: ExecutePromptDto,
  ) {
    return this.aiService.execute({
      ...aiRequest,
      tenantId: req.user.tenantId,
      // The prompt library lives in the tenant's vertical pack, so the vertical
      // is what selects it. PolicyGuard has already resolved and attached it
      // (policy.guard.ts:53). A body `vertical` is accepted for compatibility
      // and IGNORED (Anton, 2026-12-17): letting it win let any caller run
      // another vertical's prompts against this tenant's data.
      vertical: req.tenantVertical as VerticalType,
    });
  }

  @Post('analyze-entity/:id')
  @UseGuards(AuthGuard('jwt'), PolicyGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Analyze a CRM entity using AI' })
  @ApiResponse({ status: 200, description: 'Entity analysis result' })
  async analyzeEntity(
    @Request() req: AuthenticatedRequest,
    @Body() entityData: AnalyzeEntityDto,
  ) {
    // The tenant's vertical only (Anton, 2026-12-17): a body `vertical` is
    // ignored and not passed on as prompt input, and core names no default
    // vertical. A tenant with none resolves no prompt library and is told so.
    const { vertical: _ignored, ...data } = entityData;
    return this.aiService.analyzeEntity(
      req.user.tenantId,
      data,
      req.tenantVertical as VerticalType,
    );
  }

  @Post('embeddings')
  @UseGuards(AuthGuard('jwt'), PolicyGuard)
  // Writes into the store `GET /ai/search` ranks, with a caller-chosen
  // `resourceId`: staff and above (Anton, 2026-11-17). No frontend calls it.
  @Roles(PlatformRole.STAFF, PlatformRole.FIRM_ADMIN)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Create an embedding for text' })
  @ApiResponse({ status: 200, description: 'Embedding created' })
  async createEmbedding(
    @Request() req: AuthenticatedRequest,
    @Body() data: CreateEmbeddingDto,
  ) {
    return this.aiService.createEmbedding(
      req.user.tenantId,
      data.text,
      data.type,
      data.resourceId,
      data.metadata,
    );
  }

  @Get('search')
  @UseGuards(AuthGuard('jwt'), PolicyGuard)
  // Ranks every embedding in the tenant and returns the rows — not
  // own-scoped, so staff and above (Anton, 2026-11-17). No frontend calls it.
  @Roles(PlatformRole.STAFF, PlatformRole.FIRM_ADMIN)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Semantic search using embeddings' })
  @ApiQuery({ name: 'query', required: true })
  @ApiQuery({ name: 'type', required: false })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiResponse({ status: 200, description: 'Search results' })
  async semanticSearch(
    @Request() req: AuthenticatedRequest,
    @Query('query') query: string,
    @Query('type') type?: string,
    @Query('limit') limit?: string,
  ) {
    return this.aiService.semanticSearch(
      req.user.tenantId,
      query,
      type,
      limit ? parseInt(limit, 10) : 5,
    );
  }

  @Get('prompts')
  @UseGuards(AuthGuard('jwt'), PolicyGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Get available prompts' })
  @ApiQuery({ name: 'category', required: false })
  @ApiResponse({ status: 200, description: 'Prompts list' })
  async getPrompts(
    @Request() req: AuthenticatedRequest,
    @Query('category') category?: string,
  ) {
    return this.aiService.getPromptsByCategory(
      category as PromptCategory,
      req.user.tenantId,
    );
  }

  @Post('prompts')
  @UseGuards(AuthGuard('jwt'), PolicyGuard)
  // Was a mutating route with no role check at all — any authenticated
  // caller, including a `client` token, could overwrite a prompt's text.
  // Role-gated now, but `key` is still globally unique on `AiPrompt` (see
  // `AiService.resolvePrompt`'s comment), so this remains a *cross-tenant*
  // overwrite primitive at the DB level if two tenants ever pick the same
  // key — `AiService.upsertPrompt` scopes its own read and write by
  // `req.user.tenantId` below, but the unique constraint is on `key` alone
  // and a collision surfaces as a DB error, not a 403. Matches the guard
  // already on `POST /search/index/entity` and `POST /search/index/bulk`
  // for the same shape of route.
  @Roles(PlatformRole.PLATFORM_ADMIN, PlatformRole.FIRM_ADMIN)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Create or update a prompt' })
  @ApiResponse({ status: 200, description: 'Prompt saved' })
  @ApiResponse({ status: 403, description: 'Platform admin or firm admin only' })
  async upsertPrompt(
    @Request() req: AuthenticatedRequest,
    @Body() promptData: UpsertPromptDto,
  ) {
    return this.aiService.upsertPrompt(req.user.tenantId, promptData);
  }
}
