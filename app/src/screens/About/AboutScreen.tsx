import { Card, Screen } from '../../components/common/ui';
import { APP_NAME } from '../../shared/branding';

export function AboutScreen() {
  return (
    <Screen title="About">
      <Card title={APP_NAME}>
        <p>Licensed with <strong>Mrityun Labs</strong>.</p>
        <p>Developer <strong>Ahil Prasanth S</strong></p>
      </Card>
    </Screen>
  );
}
