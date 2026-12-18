import { MigrationInterface, QueryRunner, TableColumn } from 'typeorm';

export class AddIssuedDifficultyToGameRounds1795000000000 implements MigrationInterface {
  name = 'AddIssuedDifficultyToGameRounds1795000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.addColumn(
      'game_rounds',
      new TableColumn({
        name: 'issued_difficulty',
        type: 'integer',
        isNullable: true,
      }),
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.dropColumn('game_rounds', 'issued_difficulty');
  }
}