import { MigrationInterface, QueryRunner, TableColumn } from 'typeorm';

/**
 * R4-081: record why a lyric is inactive, so a source-wide takedown can be
 * told apart from an individual removal. Existing inactive rows are left
 * null ("unknown") rather than guessed.
 */
export class AddLyricDeactivationReason1795100000000 implements MigrationInterface {
  name = 'AddLyricDeactivationReason1795100000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.addColumns('lyrics', [
      new TableColumn({ name: 'deactivationReason', type: 'varchar', length: '32', isNullable: true }),
      new TableColumn({ name: 'deactivatedAt', type: 'timestamptz', isNullable: true }),
    ]);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.dropColumn('lyrics', 'deactivatedAt');
    await queryRunner.dropColumn('lyrics', 'deactivationReason');
  }
}
