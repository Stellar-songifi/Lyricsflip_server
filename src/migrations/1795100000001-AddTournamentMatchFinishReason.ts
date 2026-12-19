import { MigrationInterface, QueryRunner, TableColumn } from 'typeorm';

/**
 * R4-075: why each tournament match finished (bye, played, no_submissions,
 * blocked, withdrawn, no_content, empty).
 * R4-069: when a ready match started waiting for an active lyric.
 */
export class AddTournamentMatchFinishReason1795100000001 implements MigrationInterface {
  name = 'AddTournamentMatchFinishReason1795100000001';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.addColumns('tournament_matches', [
      new TableColumn({ name: 'finishReason', type: 'varchar', length: '32', isNullable: true }),
      new TableColumn({ name: 'waitingForContentSince', type: 'timestamptz', isNullable: true }),
    ]);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.dropColumn('tournament_matches', 'waitingForContentSince');
    await queryRunner.dropColumn('tournament_matches', 'finishReason');
  }
}
