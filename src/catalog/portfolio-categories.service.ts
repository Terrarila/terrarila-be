import { BadRequestException, ConflictException, Inject, Injectable } from '@nestjs/common';
import { DatabaseService } from '../database/database.service.js';
import type { SqlClient } from '../database/database.service.js';
import { auditChanges } from '../common/audit-context.js';
import { catalogWriteError } from '../admin/catalog-admin.service.js';

export type PortfolioCategoryInput = { name: string; slug: string; sortOrder?: number };
const columns = `id,slug,name,sort_order AS "sortOrder",revision`;
@Injectable()
export class PortfolioCategoriesService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}
  async list() {
    return (
      await this.db.query(`SELECT ${columns} FROM portfolio_categories ORDER BY sort_order,id`)
    ).rows;
  }
  async create(input: PortfolioCategoryInput, actor: string) {
    try {
      return await this.db.transaction(async (client) => {
        const row = (
          await client.query(
            `INSERT INTO portfolio_categories(name,slug,sort_order) VALUES($1,$2,$3) RETURNING ${columns}`,
            [input.name, input.slug, input.sortOrder ?? 0],
          )
        ).rows[0]!;
        await this.audit(client, actor, 'created', row.id as string, input);
        return row;
      });
    } catch (error) {
      catalogWriteError(error);
    }
  }
  async change(
    id: string,
    revision: number,
    input: Partial<PortfolioCategoryInput> | null,
    actor: string,
  ) {
    if (input && !Object.values(input).some((value) => value !== undefined))
      throw new BadRequestException('No fields to update');
    try {
      return await this.db.transaction(async (client) => {
        const before = (
          await client.query('SELECT * FROM portfolio_categories WHERE id=$1 FOR UPDATE', [id])
        ).rows[0];
        if (!before || before.revision !== revision)
          throw new ConflictException('Category changed; reload before editing');
        if (input === null)
          await client.query('DELETE FROM portfolio_categories WHERE id=$1', [id]);
        else
          await client.query(
            'UPDATE portfolio_categories SET name=$2,slug=$3,sort_order=$4,revision=revision+1,updated_at=now() WHERE id=$1',
            [
              id,
              input.name ?? before.name,
              input.slug ?? before.slug,
              input.sortOrder ?? before.sort_order,
            ],
          );
        await this.audit(
          client,
          actor,
          input === null ? 'deleted' : 'updated',
          id,
          input ?? { deleted: true },
          before,
        );
        return input === null
          ? { id, deleted: true }
          : (await client.query(`SELECT ${columns} FROM portfolio_categories WHERE id=$1`, [id]))
              .rows[0];
      });
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        (error.code === '23503' || error.code === '23001')
      )
        throw new ConflictException({
          code: 'CATEGORY_IN_USE',
          message:
            'Category đang có bể sử dụng. Hãy chuyển các bể sang category khác trước khi xoá.',
        });
      catalogWriteError(error);
    }
  }
  private async audit(
    client: SqlClient,
    actor: string,
    action: string,
    id: string,
    input: object,
    before?: unknown,
  ) {
    await client.query(
      'INSERT INTO admin_audit_log(actor_subject,action,entity_id,changes) VALUES($1,$2,$3,$4::jsonb)',
      [actor, `portfolio_categories.${action}`, id, auditChanges(input, before)],
    );
  }
}
